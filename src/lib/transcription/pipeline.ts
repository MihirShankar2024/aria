import type { PitchEvent } from '../../types/audio'
import type { Clef, KeySig, Measure, Score, TimeSig } from '../../types/score'
import { cleanNotes } from './clean'
import { quantize } from './quantize'
import { notate, readBeatEvents } from './notate'
import type { BeatEvent } from './types'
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
  /** Recording time (s) that lines up with the start of the first written bar (A/B playback). */
  scoreStartSec: number
  /** The tempo the take was actually performed at, as decoded (quarter bpm, rounded). Without a
   *  click this can differ from `settings.tempo`, which is only the starting guess. */
  detectedTempo?: number
}

/** Raw detections → BeatEvents. Pure, so the popup re-runs it on every grid/octave change. */
export function transcribe(raw: PitchEvent[], beatZeroSec: number | null, s: TranscriptionSettings): Transcription {
  const clean = cleanNotes(raw, { tempo: s.tempo })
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
