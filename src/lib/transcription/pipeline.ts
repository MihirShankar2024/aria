import type { PitchEvent } from '../../types/audio'
import type { Clef, KeySig, Measure, Note, Score, Tie, TimeSig } from '../../types/score'
import { resolvePartAccidentals } from '../accidentals'
import { cleanNotes, type CleanNote } from './clean'
import { correctToMelodyKey } from './melodyKey'
import { quantize } from './quantize'
import { notate, readBeatEvents, toUnits } from './notate'
import { spellingToMidi } from './spell'
import type { BeatEvent, EventSlur } from './types'
import type { InstrumentConfig } from '../../types/audio'

export interface TranscriptionSettings {
  tempo: number
  timeSig: TimeSig
  keySig: KeySig
  grid: 1 | 2
  /** Target instrument's concert ranges, for the automatic octave choice. */
  range?: InstrumentRange
  /** User override in octaves, applied on top of the automatic shift. */
  octaveAdjust?: number
}

export type InstrumentRange = Pick<InstrumentConfig, 'rangeMin' | 'rangeMax' | 'comfortableMin' | 'comfortableMax'>

/**
 * The whole-octave shift that best places a sung line on the target instrument. One take can't
 * reveal the singer's own range, so instead of mapping "where in my voice" to "where on the
 * instrument" we ask the instrument: rank shifts by most notes in the comfortable range, then in
 * the full range, then the SMALLEST move — so a take that already fits stays where it was sung.
 * Whole octaves only, so pitch classes and contour are untouched.
 */
export function bestOctaveShift(midis: number[], range: InstrumentRange): number {
  if (midis.length === 0) return 0
  let best = 0
  let bestKey: [number, number, number] = [-1, -1, -Infinity]
  for (let k = -4; k <= 4; k++) {
    const shifted = midis.map(m => m + 12 * k)
    const key: [number, number, number] = [
      shifted.filter(m => m >= range.comfortableMin && m <= range.comfortableMax).length,
      shifted.filter(m => m >= range.rangeMin && m <= range.rangeMax).length,
      -Math.abs(k),
    ]
    if (key[0] > bestKey[0] || (key[0] === bestKey[0] && (key[1] > bestKey[1] || (key[1] === bestKey[1] && key[2] > bestKey[2])))) {
      best = k
      bestKey = key
    }
  }
  return best
}

export interface Transcription {
  events: BeatEvent[]
  /** The automatic octave shift that was chosen (before `octaveAdjust`). */
  autoOctaves: number
  /** Recording time (s) that lines up with the start of the written melody, i.e. its first beat,
   *  leading rests included (A/B playback). */
  scoreStartSec: number
  /** The tempo the take was actually performed at, as decoded (quarter bpm, rounded). Without a
   *  click this can differ from `settings.tempo`, which is only the starting guess. */
  detectedTempo?: number
}

/** Raw detections → the cleaned monophonic line in seconds: everything before quantizing. */
export function cleanTake(raw: PitchEvent[], s: Pick<TranscriptionSettings, 'tempo'>): CleanNote[] {
  return cleanNotes(correctToMelodyKey(raw), { tempo: s.tempo })
}

/** Raw detections → BeatEvents. Pure, so the popup re-runs it on every grid/octave change. */
export function transcribe(raw: PitchEvent[], beatZeroSec: number | null, s: TranscriptionSettings): Transcription {
  const clean = cleanTake(raw, s)
  if (clean.length === 0) return { events: [], autoOctaves: 0, scoreStartSec: 0 }
  // With a click its beat zero fixes the grid phase and tempo; without, the tempo is decoded
  // from the take (the typed tempo is the prior) and the first note is beat 1.
  const q = quantize(clean, { tempo: s.tempo, beatZeroSec, grid: s.grid, timeSig: s.timeSig })
  const autoOctaves = s.range ? bestOctaveShift(q.events.map(e => e.pitches[0].midi), s.range) : 0
  const semis = 12 * (autoOctaves + (s.octaveAdjust ?? 0))
  const events = semis === 0 ? q.events : q.events.map(e => ({ ...e, pitches: e.pitches.map(p => ({ ...p, midi: p.midi + semis })) }))
  return { events, autoOctaves, scoreStartSec: q.startSec, detectedTempo: Math.round(q.tempo) }
}

export const PREVIEW_PART_ID = 'transcription'

/** A throwaway one-part score holding the proposal, edited in the popup with the real editor. */
export function buildPreviewScore(events: BeatEvent[], o: {
  tempo: number; timeSig: TimeSig; keySig: KeySig; instrument: string; clef: Clef; seed: string
}): Score {
  const res = notate({ events, measures: [], startIndex: 0, globalTimeSig: o.timeSig, globalKeySig: o.keySig, idSeed: o.seed })
  const measures: Measure[] = []
  for (let i = 0; i <= res.lastIndex; i++) {
    measures.push({ id: `${o.seed}:bar${i}`, number: i + 1, notes: res.perMeasure.get(i) ?? [] })
  }
  if (measures.length === 0) {
    measures.push({ id: `${o.seed}:bar0`, number: 1, notes: [{ id: `${o.seed}:r`, type: 'rest', duration: 'whole', dots: 0, voice: 1 }] })
  }
  return {
    id: 'transcription-preview',
    title: 'Transcription',
    tempo: o.tempo,
    globalTimeSig: o.timeSig,
    globalKeySig: o.keySig,
    parts: [{ id: PREVIEW_PART_ID, name: 'Transcription', instrument: o.instrument, clef: o.clef, measures, ties: res.ties, annotations: [] }],
    tempoChanges: [],
  }
}

/** The (possibly edited) preview back to BeatEvents for insertion. */
export function previewToEvents(score: Score): BeatEvent[] {
  const part = score.parts[0]
  return readBeatEvents({
    measures: part.measures, ties: part.ties ?? [],
    globalTimeSig: score.globalTimeSig, globalKeySig: score.globalKeySig,
  }).events.map(e => ({ ...e, keep: undefined, pitches: e.pitches.map(p => ({ midi: p.midi })) }))
}

/**
 * Slurs on the edited preview that are not genuine duration ties.
 *
 * A duration tie is the same sounding pitch with no other note of that voice between the
 * endpoints. `readBeatEvents` already merges those into one event (and `notate` recreates the
 * tie), so a curve whose ends fall in the same event is dropped. A same-pitch curve with an
 * intervening note is a phrase slur and is kept. Each endpoint is the event that note was
 * merged into, so a slur drawn on a tied continuation still names the outer sounding note.
 */
export function previewSlurSpans(score: Score): EventSlur[] {
  const part = score.parts[0]
  if (!part) return []
  const ties = part.ties ?? []
  if (ties.length === 0) return []
  const { noteEventIndex } = readBeatEvents({
    measures: part.measures, ties,
    globalTimeSig: score.globalTimeSig, globalKeySig: score.globalKeySig,
  })
  const notes = part.measures.flatMap(m => m.notes.filter((e): e is Note => e.type === 'note' && e.voice === 1))
  const order = new Map(notes.map((e, i) => [e.id, i]))
  const offsets = resolvePartAccidentals(part.measures, ties, score.globalKeySig)
  const sounding = (noteId: string, pitchId: string): number | undefined => {
    const ev = notes.find(e => e.id === noteId)
    const p = ev?.pitches.find(x => x.id === pitchId)
    if (!p) return undefined
    return spellingToMidi({ step: p.step, octave: p.octave, alter: offsets.get(p.id) ?? 0 })
  }
  const spans: EventSlur[] = []
  const seen = new Set<string>()
  for (const t of ties) {
    const fromIdx = noteEventIndex.get(t.from.note)
    const toIdx = noteEventIndex.get(t.to.note)
    if (fromIdx === undefined || toIdx === undefined) continue
    const a = Math.min(fromIdx, toIdx)
    const b = Math.max(fromIdx, toIdx)
    if (a === b) continue
    const ma = sounding(t.from.note, t.from.pitch)
    const mb = sounding(t.to.note, t.to.pitch)
    if (ma !== undefined && ma === mb) {
      const i0 = order.get(t.from.note)
      const i1 = order.get(t.to.note)
      if (i0 !== undefined && i1 !== undefined && Math.abs(i0 - i1) === 1) continue
    }
    const key = `${a}-${b}`
    if (seen.has(key)) continue
    seen.add(key)
    spans.push({ fromEventIndex: a, toEventIndex: b })
  }
  return spans
}

/** Id prefix for auto legato slurs, so the review toggle can remove only those. */
export const LEGATO_TIE_PREFIX = 'legato:'

/**
 * Maximal runs of notes heard as one continuous sound. Each note after the first was slurred
 * in, was not re-attacked, and starts exactly where the previous event ends. Not written onto
 * the score until the user asks.
 */
export function legatoGroups(events: BeatEvent[]): EventSlur[] {
  const spans: EventSlur[] = []
  let start = 0
  for (let i = 1; i <= events.length; i++) {
    const prev = events[i - 1]
    const cur = events[i]
    const extendsGroup = !!cur && !!cur.slurredIn && !cur.reattack
      && toUnits(prev.onset) + toUnits(prev.length) === toUnits(cur.onset)
    if (!extendsGroup) {
      if (i - start >= 2) spans.push({ fromEventIndex: start, toEventIndex: i - 1 })
      start = i
    }
  }
  return spans
}

/**
 * The would-be legato slurs for a freshly notated preview: from the first written piece of the
 * start event to the last written piece of the end event. Pitch 0 — a transcription is monophonic.
 * Empty until the review toggle turns them on.
 */
export function legatoTies(events: BeatEvent[], score: Score): Tie[] {
  const groups = legatoGroups(events)
  if (groups.length === 0) return []
  const pieces = eventPieces(score)
  const ties: Tie[] = []
  for (const g of groups) {
    const from = pieces[g.fromEventIndex]
    const to = pieces[g.toEventIndex]
    if (!from || !to || from.first.note === to.last.note) continue
    ties.push({
      id: `${LEGATO_TIE_PREFIX}${g.fromEventIndex}-${g.toEventIndex}`,
      from: from.first,
      to: to.last,
    })
  }
  return ties
}

/** First and last written piece of each event `readBeatEvents` would return, in event order. */
function eventPieces(score: Score): ({ first: Tie['from']; last: Tie['from'] } | undefined)[] {
  const part = score.parts[0]
  if (!part) return []
  const { noteEventIndex } = readBeatEvents({
    measures: part.measures, ties: part.ties ?? [],
    globalTimeSig: score.globalTimeSig, globalKeySig: score.globalKeySig,
  })
  const groups = new Map<number, Note[]>()
  for (const m of part.measures) for (const e of m.notes) {
    if (e.type !== 'note') continue
    const idx = noteEventIndex.get(e.id)
    if (idx === undefined) continue
    const list = groups.get(idx) ?? []
    list.push(e)
    groups.set(idx, list)
  }
  const pieces: ({ first: Tie['from']; last: Tie['from'] } | undefined)[] = []
  for (const [idx, list] of groups) {
    const first = list[0]
    const last = list[list.length - 1]
    const a = first.pitches[0]
    const b = last.pitches[0]
    if (!a || !b) continue
    pieces[idx] = { first: { note: first.id, pitch: a.id }, last: { note: last.id, pitch: b.id } }
  }
  return pieces
}
