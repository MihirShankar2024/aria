import type { Duration, Measure, Note, NoteEvent, Pitch, TimeSig, Tie, VoiceNumber } from '../../types/score'
import type { ScoreAction } from '../../state/actions'
import { effectiveTimeSigAt, measureBeatCount, measureCapacity, noteBeatDuration } from '../beats'

const EPS = 1e-6
const VOICES: VoiceNumber[] = [1, 2]

/** Writable note values, longest first, for greedy decomposition of a beat length. */
const UNITS: { duration: Duration; dots: 0 | 1; beats: number }[] = [
  { duration: 'whole', dots: 1, beats: 6 },
  { duration: 'whole', dots: 0, beats: 4 },
  { duration: 'half', dots: 1, beats: 3 },
  { duration: 'half', dots: 0, beats: 2 },
  { duration: 'quarter', dots: 1, beats: 1.5 },
  { duration: 'quarter', dots: 0, beats: 1 },
  { duration: 'eighth', dots: 1, beats: 0.75 },
  { duration: 'eighth', dots: 0, beats: 0.5 },
  { duration: 'sixteenth', dots: 1, beats: 0.375 },
  { duration: 'sixteenth', dots: 0, beats: 0.25 },
]

/**
 * Express a beat length as a sequence of writable note values, longest first. Used when a
 * pasted event straddles a barline: each side of the split may need more than one note
 * (3.5 beats → dotted half + eighth), chained by ties so the sounded duration is exact.
 * Lengths finer than a sixteenth can't be written, so the remainder is dropped (callers
 * only ever pass lengths built from sixteenth-grid events).
 */
export function decomposeBeats(beats: number): { duration: Duration; dots: 0 | 1 }[] {
  const out: { duration: Duration; dots: 0 | 1 }[] = []
  let rem = beats
  for (const u of UNITS) {
    while (rem >= u.beats - EPS) { out.push({ duration: u.duration, dots: u.dots }); rem -= u.beats }
  }
  return out
}

/** A contiguous stretch of free space in one measure, for one voice. */
interface Segment { index: number; free: number }

/**
 * The run of free space available to `voice` starting at measure `startIndex`: the tail of
 * that measure, then each following measure that is entirely empty for the voice. The run
 * stops at the first measure already holding notes or rests in that voice (paste never
 * displaces existing content) and at the end of the piece.
 */
function freeRun(measures: Measure[], startIndex: number, voice: VoiceNumber, globalTimeSig: TimeSig, need: number): Segment[] {
  const segments: Segment[] = []
  let total = 0
  const start = measures[startIndex]
  if (!start) return segments
  const startFree = measureCapacity(effectiveTimeSigAt(measures, startIndex, globalTimeSig)) - measureBeatCount(start, voice)
  if (startFree > EPS) { segments.push({ index: startIndex, free: startFree }); total += startFree }
  for (let k = startIndex + 1; k < measures.length && total < need - EPS; k++) {
    if (measureBeatCount(measures[k], voice) > EPS) break
    const free = measureCapacity(effectiveTimeSigAt(measures, k, globalTimeSig))
    segments.push({ index: k, free })
    total += free
  }
  return segments
}

/** One written fragment of a (possibly split) source event, already assigned to a measure. */
interface Fragment { measureIndex: number; event: NoteEvent }

function freshPitches(pitches: Pitch[]): Pitch[] {
  return pitches.map(p => ({ ...p, id: crypto.randomUUID() }))
}

/**
 * Lay one voice's events out across `segments`, splitting any event that crosses a segment
 * (measure) boundary into tied fragments. Returns null when the run is too short.
 */
function layOutVoice(events: NoteEvent[], segments: Segment[]): { fragments: Fragment[]; ties: Tie[] } | null {
  const fragments: Fragment[] = []
  const ties: Tie[] = []
  let si = 0
  let room = segments[0]?.free ?? 0

  for (const source of events) {
    let remaining = noteBeatDuration(source)
    // Fragments of THIS source event, in order, so consecutive ones can be tied together.
    const pieces: NoteEvent[] = []
    while (remaining > EPS) {
      while (room <= EPS) {
        si++
        if (si >= segments.length) return null
        room = segments[si].free
      }
      const take = Math.min(remaining, room)
      for (const { duration, dots } of decomposeBeats(take)) {
        const first = pieces.length === 0
        const base = first
          ? { ...source, duration, dots }
          : source.type === 'note'
            ? { ...source, id: crypto.randomUUID(), pitches: freshPitches(source.pitches), duration, dots, articulations: undefined }
            : { ...source, id: crypto.randomUUID(), duration, dots, articulations: undefined }
        pieces.push(base as NoteEvent)
        fragments.push({ measureIndex: segments[si].index, event: base as NoteEvent })
      }
      remaining -= take
      room -= take
    }
    // Chain the fragments of a split note: every head carries a tie to its continuation.
    if (source.type === 'note' && pieces.length > 1) {
      for (let i = 0; i < pieces.length - 1; i++) {
        const from = pieces[i] as Note
        const to = pieces[i + 1] as Note
        from.tied = true
        for (let p = 0; p < from.pitches.length && p < to.pitches.length; p++) {
          ties.push({ id: crypto.randomUUID(), from: { note: from.id, pitch: from.pitches[p].id }, to: { note: to.id, pitch: to.pitches[p].id } })
        }
      }
    }
  }
  return { fragments, ties }
}

export type PastePlan =
  | { ok: true; actions: ScoreAction[] }
  | { ok: false; reason: 'no-space' }

/**
 * Plan a paste of `events` (already cloned with fresh ids) starting at measure `startIndex`.
 *
 * The clipboard flows into whatever free space follows, crossing barlines as needed: it fills
 * the tail of the start measure, then each following measure that is empty for that voice,
 * splitting events at barlines into tied fragments so the copied rhythm is reproduced exactly
 * under each measure's own time signature. Existing notes and rests are never displaced — if
 * the free run ends before the clipboard does (later content in the way, or no measures left)
 * the plan fails with `no-space` and nothing is applied.
 */
export function planPaste(args: {
  partId: string
  measures: Measure[]
  startIndex: number
  events: NoteEvent[]
  globalTimeSig: TimeSig
}): PastePlan {
  const { partId, measures, startIndex, events, globalTimeSig } = args
  if (events.length === 0 || !measures[startIndex]) return { ok: false, reason: 'no-space' }

  const additions = new Map<number, NoteEvent[]>()
  const ties: Tie[] = []
  for (const voice of VOICES) {
    const ofVoice = events.filter(ev => ev.voice === voice)
    if (ofVoice.length === 0) continue
    const need = ofVoice.reduce((s, ev) => s + noteBeatDuration(ev), 0)
    const laid = layOutVoice(ofVoice, freeRun(measures, startIndex, voice, globalTimeSig, need))
    if (!laid) return { ok: false, reason: 'no-space' }
    for (const f of laid.fragments) {
      const list = additions.get(f.measureIndex) ?? []
      list.push(f.event)
      additions.set(f.measureIndex, list)
    }
    ties.push(...laid.ties)
  }
  if (additions.size === 0) return { ok: false, reason: 'no-space' }

  // Appended after the measure's existing events: within a voice that is document order (free
  // space is always the tail), and cross-voice order carries no meaning.
  const edits = [...additions.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, added]) => ({ partId, measureId: measures[index].id, notes: [...measures[index].notes, ...added] }))

  const actions: ScoreAction[] = [{ type: 'APPLY_MEASURE_NOTES', edits }]
  if (ties.length) actions.push({ type: 'ADD_TIES', partId, ties })
  return { ok: true, actions }
}
