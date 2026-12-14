import type { NoteEvent, Score, Tie } from '../../types/score'
import type { ScoreAction } from '../../state/actions'
import { notate, readBeatEvents, toUnits, fromUnits, type NotateResult } from './notate'
import type { BeatEvent, EventSlur } from './types'

export type RippleRefusal = 'no-part' | 'no-measure' | 'two-voices' | 'tuplet' | 'empty'

export type RipplePlan =
  | { ok: true; actions: ScoreAction[]; insertedNoteIds: string[]; lastIndex: number }
  | { ok: false; reason: RippleRefusal }

/**
 * Plan an Insert-style drop of a transcription that PUSHES LATER everything after the gap.
 *
 * The part's voice-1 content from the gap to the end is read back as BeatEvents (tie chains
 * merged, rests as gaps, trailing rests dropped — filler shouldn't force new bars), shifted by the
 * melody's length, and the melody + shifted tail are re-notated from the gap so every barline and
 * beat split is correct at its new position. Kept notes retain their ids, pitch ids and
 * articulations, so slurs and event-anchored marks follow them.
 *
 * Only the target part moves (inherent to "push later"); bars added at the end are added to every
 * part so the score stays barline-aligned. The result is one action list for `dispatchBatch`
 * (a single undo step). v1 refuses bars with a second voice or tuplets from the gap onward.
 */
export function planRippleInsert(args: {
  score: Score
  partId: string
  measureIndex: number
  /** Index into `measures[measureIndex].notes` — the Insert-mode gap. */
  gapIndex: number
  events: BeatEvent[]
  /** Slurs from the review staff, as indices into `events`. Omitted when the caller has none
   *  (lead-in rests pass `events: []`). Retargeted onto the outer written pieces after `notate`. */
  slurs?: EventSlur[]
  /** Silence to insert, in sixteenths: the span pushed in is max(melody end, this). With no
   *  events it inserts pure rest (the popup's "lead-in rests"). */
  restUnits?: number
  /** Unique per call; scopes every minted id. */
  seed: string
}): RipplePlan {
  const { score, partId, measureIndex, gapIndex, events, seed } = args
  const restUnits = args.restUnits ?? 0
  if (events.length === 0 && restUnits <= 0) return { ok: false, reason: 'empty' }
  const partIndex = score.parts.findIndex(p => p.id === partId)
  const part = score.parts[partIndex]
  if (!part) return { ok: false, reason: 'no-part' }
  const measures = part.measures
  const start = measures[measureIndex]
  if (!start) return { ok: false, reason: 'no-measure' }

  const affected = measures.slice(measureIndex)
  if (affected.some(m => m.notes.some(e => e.voice === 2))) return { ok: false, reason: 'two-voices' }
  if (affected.some(m => (m.tuplets?.length ?? 0) > 0)) return { ok: false, reason: 'tuplet' }

  const ties = part.ties ?? []
  const head: NoteEvent[] = start.notes.slice(0, gapIndex)
  const tail = readBeatEvents({
    measures, ties,
    globalTimeSig: score.globalTimeSig, globalKeySig: score.globalKeySig,
    startIndex: measureIndex, startEventIndex: gapIndex,
  })

  const melodyEnd = Math.max(restUnits, ...events.map(e => toUnits(e.onset) + toUnits(e.length)))
  const combined: BeatEvent[] = [
    ...events.map(e => ({ ...e, keep: undefined })),
    ...tail.events.map(e => ({ ...e, onset: fromUnits(toUnits(e.onset) + melodyEnd) })),
  ]

  // A genuine tie from before the gap into the tail no longer connects adjacent notes: drop it
  // and clear the head note's `tied` flag. (Slurs over the gap simply widen; they are kept.)
  const before = new Set<string>([
    ...measures.slice(0, measureIndex).flatMap(m => m.notes.map(e => e.id)),
    ...head.map(e => e.id),
  ])
  const tailIds = new Set(tail.events.map(e => e.keep!.id))
  const brokenTies: Tie[] = ties.filter(t => before.has(t.from.note) && tailIds.has(t.to.note) && isGenuineTie(t, score, partIndex))
  const untie = new Set(brokenTies.map(t => t.from.note))
  const headOut = head.map(e => (e.type === 'note' && untie.has(e.id) ? { ...e, tied: false } : e))

  const res = notate({
    events: combined, measures, startIndex: measureIndex, head: headOut,
    globalTimeSig: score.globalTimeSig, globalKeySig: score.globalKeySig, idSeed: seed,
  })

  const actions: ScoreAction[] = []
  const extra = res.lastIndex - (measures.length - 1)
  const barSeed = `${seed}:bars`
  if (extra > 0) actions.push({ type: 'ADD_MEASURES', count: extra, seed: barSeed })
  // ADD_MEASURES mints ids from one counter across parts in order (`idsFrom` in scoreReducer).
  const measureIdAt = (m: number) => (m < measures.length ? measures[m].id : `${barSeed}-${partIndex * extra + (m - measures.length)}`)

  const edits: { partId: string; measureId: string; notes: NoteEvent[] }[] = []
  for (let m = measureIndex; m <= res.lastIndex; m++) {
    edits.push({ partId, measureId: measureIdAt(m), notes: res.perMeasure.get(m)! })
  }
  // A broken tie's source can sit in an EARLIER, otherwise untouched bar (gap at index 0):
  // clear its `tied` flag there too.
  for (const m of measures.slice(0, measureIndex)) {
    if (m.notes.some(e => untie.has(e.id))) {
      edits.unshift({ partId, measureId: m.id, notes: m.notes.map(e => (e.type === 'note' && untie.has(e.id) ? { ...e, tied: false } : e)) })
    }
  }
  actions.push({ type: 'APPLY_MEASURE_NOTES', edits })
  for (const t of brokenTies) actions.push({ type: 'REMOVE_TIE', partId, tieId: t.id })
  const tiesOut = [...res.ties, ...slursForMelody(res, seed, events.length, args.slurs ?? [])]
  if (tiesOut.length) actions.push({ type: 'ADD_TIES', partId, ties: tiesOut })

  const melodyPrefix = new Set(events.map((_, i) => `${seed}:e${i}.`))
  const insertedNoteIds = res.noteIds.filter(id => [...melodyPrefix].some(p => id.startsWith(p)))
  return { ok: true, actions, insertedNoteIds, lastIndex: res.lastIndex }
}

/**
 * Retarget review slurs onto the notes `notate` just wrote. Melody event i's pieces are
 * `${seed}:e${i}.*` (keep is cleared on the way in). The curve runs from the first piece of
 * the start event to the last piece of the end event, so a slur drawn on a tied continuation
 * widens to the outer sounding note. Spans that land on one event are duration ties `notate`
 * already emitted — not copied again.
 */
function slursForMelody(res: NotateResult, seed: string, eventCount: number, slurs: EventSlur[]): Tie[] {
  if (slurs.length === 0 || eventCount === 0) return []
  const pieces: { note: string; pitch: string }[][] = Array.from({ length: eventCount }, () => [])
  const prefix = `${seed}:e`
  for (let m = 0; m <= res.lastIndex; m++) {
    for (const e of res.perMeasure.get(m) ?? []) {
      if (e.type !== 'note' || !e.id.startsWith(prefix)) continue
      const rest = e.id.slice(prefix.length)
      const dot = rest.indexOf('.')
      if (dot <= 0) continue
      const idx = Number(rest.slice(0, dot))
      if (!Number.isInteger(idx) || idx < 0 || idx >= eventCount) continue
      const pitch = e.pitches[0]?.id
      if (!pitch) continue
      pieces[idx].push({ note: e.id, pitch })
    }
  }
  const seen = new Set(res.ties.map(t => `${t.from.note}|${t.from.pitch}>${t.to.note}|${t.to.pitch}`))
  const out: Tie[] = []
  for (const span of slurs) {
    let fromI = span.fromEventIndex
    let toI = span.toEventIndex
    if (fromI > toI) [fromI, toI] = [toI, fromI]
    if (fromI === toI || fromI < 0 || toI >= eventCount) continue
    const fromPieces = pieces[fromI]
    const toPieces = pieces[toI]
    if (!fromPieces?.length || !toPieces?.length) continue
    const from = fromPieces[0]
    const to = toPieces[toPieces.length - 1]
    if (from.note === to.note) continue
    const key = `${from.note}|${from.pitch}>${to.note}|${to.pitch}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ id: `${seed}:slur${fromI}-${toI}`, from, to })
  }
  return out
}

// Same letter+octave on both ends = a tie (sustain); otherwise it is a slur.
function isGenuineTie(t: Tie, score: Score, partIndex: number): boolean {
  let a: { step: string; octave: number } | undefined
  let b: { step: string; octave: number } | undefined
  for (const m of score.parts[partIndex].measures) for (const e of m.notes) {
    if (e.type !== 'note') continue
    if (e.id === t.from.note) a = e.pitches.find(p => p.id === t.from.pitch)
    if (e.id === t.to.note) b = e.pitches.find(p => p.id === t.to.pitch)
  }
  return !!a && !!b && a.step === b.step && a.octave === b.octave
}
