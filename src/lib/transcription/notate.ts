import type { KeySig, Measure, Note, NoteEvent, Rest, Tie, TimeSig, VoiceNumber } from '../../types/score'
import { effectiveTimeSigAt, measureCapacity, noteBeatDuration } from '../beats'
import { effectiveKeySig, keySigOffsets, resolvePartAccidentals } from '../accidentals'
import { normalizeRestsByVoice } from '../rests'
import { r, type Rational } from '../rational'
import { splitNoteSpan } from './rhythm'
import { BarAccidentals, spellMidi, spellingToMidi } from './spell'
import type { BeatEvent, Spelling } from './types'

const U = 4 // sixteenth units per quarter beat

/** Rational quarter-beats → integer sixteenth units. v1 is a 16th grid (no tuplets), so a finer
 *  value is a caller bug, not something to round silently. */
export function toUnits(x: Rational): number {
  const units = (x.num * U) / x.den
  if (!Number.isInteger(units)) throw new Error(`notate: ${x.num}/${x.den} beats is off the sixteenth grid`)
  return units
}

export const fromUnits = (units: number): Rational => r(units, U)

const unitsOf = (e: NoteEvent) => Math.round(noteBeatDuration(e) * U)

export interface NotateArgs {
  /** Sorted by onset, non-overlapping. Onsets are relative to the end of `head`. */
  events: BeatEvent[]
  /** The part's measures (time + key signatures; bars past the end extend the last ones). */
  measures: Measure[]
  startIndex: number
  /** Events of `voice` kept at the start of `measures[startIndex]`, before the origin. */
  head?: NoteEvent[]
  globalTimeSig: TimeSig
  globalKeySig: KeySig
  /** Prefix for every minted id — must be unique per call (reducer purity, see `makeRest`). */
  idSeed: string
  voice?: VoiceNumber
}

export interface NotateResult {
  /** measure index → the voice's complete event list for that bar (head included). */
  perMeasure: Map<number, NoteEvent[]>
  /** Ties chaining the written pieces of each event. */
  ties: Tie[]
  /** Last measure index written (may be ≥ measures.length → bars must be added). */
  lastIndex: number
  /** Ids of every written note piece, in order. */
  noteIds: string[]
}

interface Item { start: number; units: number; note: Note; spellings: Spelling[]; continuation: boolean }

/**
 * Write BeatEvents into bars: split each event at barlines and beat-hierarchy boundaries
 * (`splitNoteSpan`), tie the pieces, spell pitches per bar (key + accidental memory), fill gaps
 * and the final bar's tail with canonical rests. Shared by the transcription popup (no head,
 * startIndex 0) and the ripple insert (head = the bar's content before the gap).
 */
export function notate(args: NotateArgs): NotateResult {
  const { events, measures, startIndex, globalTimeSig, globalKeySig, idSeed } = args
  const voice = args.voice ?? 1
  const head = (args.head ?? []).filter(e => e.voice === voice)

  const clampIdx = (i: number) => Math.max(0, Math.min(i, measures.length - 1))
  const tsAt = (i: number) => (measures.length ? effectiveTimeSigAt(measures, clampIdx(i), globalTimeSig) : globalTimeSig)
  const keyAt = (i: number) => (measures.length ? effectiveKeySig(measures, clampIdx(i), globalKeySig) : globalKeySig)
  const capAt = (i: number) => Math.round(measureCapacity(tsAt(i)) * U)

  const items = new Map<number, Item[]>()
  const ties: Tie[] = []
  const noteIds: string[] = []
  const originOffset = head.reduce((s, e) => s + unitsOf(e), 0)

  let lastIndex = startIndex
  events.forEach((ev, i) => {
    // Locate the onset: walk bars from the origin.
    let m = startIndex
    let off = originOffset + toUnits(ev.onset)
    while (off >= capAt(m)) { off -= capAt(m); m++ }
    let remaining = toUnits(ev.length)
    if (remaining <= 0) return

    const spellings = ev.pitches.map(p => p.spelling ?? spellMidi(p.midi, keyAt(m)))
    let prev: Note | null = null
    let k = 0
    while (remaining > 0) {
      const take = Math.min(capAt(m) - off, remaining)
      for (const sp of splitNoteSpan(off, off + take, tsAt(m))) {
        const first = k === 0
        const note: Note = {
          id: first && ev.keep ? ev.keep.id : `${idSeed}:e${i}.${k}`,
          type: 'note',
          pitches: spellings.map((s, j) => ({
            id: first && ev.pitches[j].id ? ev.pitches[j].id! : `${idSeed}:e${i}.${k}.p${j}`,
            step: s.step, octave: s.octave, accidental: null,   // resolved per bar below
          })),
          duration: sp.duration,
          dots: sp.dots,
          tied: false,
          voice,
          ...(first && ev.keep?.articulations?.length ? { articulations: ev.keep.articulations } : {}),
        }
        if (prev) {
          const from = prev
          from.tied = true
          from.pitches.forEach((p, j) => ties.push({
            id: `${idSeed}:t${i}.${k}.${j}`,
            from: { note: from.id, pitch: p.id },
            to: { note: note.id, pitch: note.pitches[j].id },
          }))
        }
        const list = items.get(m) ?? []
        list.push({ start: sp.start, units: sp.units, note, spellings, continuation: !first })
        items.set(m, list)
        noteIds.push(note.id)
        prev = note
        k++
      }
      remaining -= take
      lastIndex = Math.max(lastIndex, m)
      off += take
      if (off >= capAt(m)) { off = 0; m++ }
    }
  })

  const perMeasure = new Map<number, NoteEvent[]>()
  for (let m = startIndex; m <= lastIndex; m++) {
    const ts = tsAt(m)
    const bar = new BarAccidentals(keySigOffsets(keyAt(m).fifths))
    const list: NoteEvent[] = []
    let cursor = 0
    const fill = (to: number) => {
      for (const u of [16, 8, 4, 2, 1]) {
        while (to - cursor >= u) { list.push(scratchRest(`${idSeed}:m${m}:f${cursor}`, u, voice)); cursor += u }
      }
    }
    if (m === startIndex) {
      // Head notes keep their written accidentals; replay them so the memory is right after the gap.
      for (const e of head) {
        if (e.type === 'note') e.pitches.forEach(p => bar.observe(p))
        list.push(e)
      }
      cursor = originOffset
    }
    for (const it of (items.get(m) ?? []).sort((a, b) => a.start - b.start)) {
      fill(it.start)
      // A tie continuation inherits its sounding pitch through the tie and writes no accidental
      // (and, per resolvePartAccidentals, establishes no memory).
      if (!it.continuation) {
        it.note.pitches = it.note.pitches.map((p, j) => ({ ...p, accidental: bar.write(it.spellings[j]) }))
      }
      list.push(it.note)
      cursor = it.start + it.units
    }
    fill(capAt(m))
    perMeasure.set(m, normalizeRestsByVoice(list, ts, undefined, `${idSeed}:m${m}`))
  }

  return { perMeasure, ties, lastIndex, noteIds }
}

function scratchRest(id: string, units: number, voice: VoiceNumber): Rest {
  const map: Record<number, Rest['duration']> = { 16: 'whole', 8: 'half', 4: 'quarter', 2: 'eighth', 1: 'sixteenth' }
  return { id, type: 'rest', duration: map[units], dots: 0, voice }
}

// ── the inverse: bars → BeatEvents ─────────────────────────────────────────────

export interface ReadResult {
  events: BeatEvent[]
  /** End of the last note, origin-relative, in sixteenth units (0 when there are none). */
  endUnits: number
  /** Every note of the voice, including tied continuations, → the event it was merged into. */
  noteEventIndex: Map<string, number>
}

/**
 * Read one voice back into BeatEvents, from (startIndex, startEventIndex) to the end of the part.
 * Genuine tie chains merge into one event, rests become gaps, and sounding pitches come from
 * `resolvePartAccidentals` — so spelling AND pitch survive the round-trip. The first note of each
 * chain keeps its id, pitch ids and articulations (so slurs/marks on it survive re-notation).
 */
export function readBeatEvents(args: {
  measures: Measure[]
  ties: Tie[]
  globalTimeSig: TimeSig
  globalKeySig: KeySig
  startIndex?: number
  /** Index into `measures[startIndex].notes` where reading begins (an Insert-mode gap index). */
  startEventIndex?: number
  voice?: VoiceNumber
}): ReadResult {
  const { measures, ties, globalTimeSig, globalKeySig } = args
  const startIndex = args.startIndex ?? 0
  const voice = args.voice ?? 1
  const offsets = resolvePartAccidentals(measures, ties, globalKeySig)
  const tied = new Set(ties.map(t => `${t.from.note}|${t.from.pitch}>${t.to.note}`))

  const events: BeatEvent[] = []
  const noteEventIndex = new Map<string, number>()
  let pos = 0
  let endUnits = 0
  let chain: { event: BeatEvent; noteId: string; pitchIds: string[] } | null = null

  for (let m = startIndex; m < measures.length; m++) {
    const all = measures[m].notes
    const from = m === startIndex ? (args.startEventIndex ?? 0) : 0
    let room = Math.round(measureCapacity(effectiveTimeSigAt(measures, m, globalTimeSig)) * U)
    room -= all.slice(0, from).filter(e => e.voice === voice).reduce((s, e) => s + unitsOf(e), 0)
    for (const e of all.slice(from)) {
      if (e.voice !== voice) continue
      const units = unitsOf(e)
      room -= units
      if (e.type === 'rest') { chain = null; pos += units; continue }
      const spellings: Spelling[] = e.pitches.map(p => ({ step: p.step, octave: p.octave, alter: offsets.get(p.id) ?? 0 }))
      const midis = spellings.map(spellingToMidi)
      const c = chain
      const continues = !!c && c.pitchIds.length === e.pitches.length
        && c.event.pitches.every((bp, j) => bp.midi === midis[j] && tied.has(`${c.noteId}|${c.pitchIds[j]}>${e.id}`))
      if (c && continues) {
        c.event.length = fromUnits(toUnits(c.event.length) + units)
        c.noteId = e.id
        c.pitchIds = e.pitches.map(p => p.id)
      } else {
        const event: BeatEvent = {
          onset: fromUnits(pos),
          length: fromUnits(units),
          pitches: e.pitches.map((p, j) => ({ midi: midis[j], spelling: spellings[j], id: p.id })),
          keep: { id: e.id, ...(e.articulations?.length ? { articulations: e.articulations } : {}) },
        }
        events.push(event)
        chain = { event, noteId: e.id, pitchIds: e.pitches.map(p => p.id) }
      }
      noteEventIndex.set(e.id, events.length - 1)
      pos += units
      endUnits = pos
    }
    // An under-filled bar (incomplete voice) still occupies its full length on the timeline.
    if (room > 0) { pos += room; chain = null }
  }
  return { events, endUnits, noteEventIndex }
}
