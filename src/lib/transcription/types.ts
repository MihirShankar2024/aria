import type { NoteArticulation, NoteName } from '../../types/score'
import type { Rational } from '../rational'

/** A concrete spelling: letter + octave + semitone alteration (−2…+2). */
export interface Spelling {
  step: NoteName
  octave: number
  alter: number
}

/** One sounding pitch of a BeatEvent. `spelling` pins the letter (existing notes being rippled
 *  keep theirs); without it the pitch is spelled from the key. `id` keeps a notehead's identity
 *  so ties/slurs attached to it survive re-notation. */
export interface BeatPitch {
  midi: number
  spelling?: Spelling
  id?: string
}

/**
 * The transcription's notation-independent form: WHEN a note starts and HOW LONG it lasts, in
 * quarter-note beats from an origin, with no barlines or note values baked in. Notation is derived
 * from it at the point of use (`notate`), so the same melody is re-barred correctly wherever it is
 * dropped. Gaps between events are rests.
 */
export interface BeatEvent {
  onset: Rational
  length: Rational
  pitches: BeatPitch[]          // ≥ 1; a transcription is always a single pitch
  confidence?: number           // 0–1, from the detector (transcriptions only)
  /** Identity to carry onto the FIRST written piece (rippled existing notes). */
  keep?: { id: string; articulations?: NoteArticulation[] }
  /** The kept onset began inside the previous sound (no gap, no level dip) at a new pitch. */
  slurredIn?: boolean
  /** The detector heard a fresh attack on this onset: it cannot extend a legato group. */
  reattack?: boolean
}

/**
 * A slur carried from the review staff onto the inserted melody, as indices into the
 * `BeatEvent`s `readBeatEvents` / `previewToEvents` would return. The curve is retargeted
 * onto the outer written pieces of those events at insert time.
 */
export interface EventSlur {
  fromEventIndex: number
  toEventIndex: number
}
