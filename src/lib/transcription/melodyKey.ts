import type { PitchEvent } from '../../types/audio'
import type { KeySig } from '../../types/score'
import { snapToKey } from './tuning'

const AMBIGUOUS_CENTS = 35   // median |cents| above this: a one-semitone re-reading is worth scoring
const HALFWAY_CENTS = 45     // within 5¢ of ±50, an equally clean scale may follow the cents
const MIN_FIT = 0.8          // a key must cover this much of the (weighted) sung time
const MIN_MARGIN = 0.12      // best score must clear the runner-up by this much
const TIE_FIT = 0.05         // at the coin flip, a cents-leaning shift may be this much less in-scale
const MIN_FIT_GAIN = 0.25    // short of the coin flip, a shift has to be this much cleaner

const MAJOR = [0, 2, 4, 5, 7, 9, 11]
// Natural minor, plus the raised 6th and raised 7th, so a leading tone still counts as minor.
const MINOR = [0, 2, 3, 5, 7, 8, 9, 10, 11]

export interface MelodyKey {
  tonicPc: number
  mode: 'major' | 'minor'
  /** Share of duration-weight that lands on the scale. */
  fit: number
}

const pcOf = (m: number) => ((m % 12) + 12) % 12
const dur = (e: PitchEvent) => Math.max(0, e.endTime - e.startTime)

/**
 * Tonal center of the take. Each pitch class is weighted by how long it sounds, and the final
 * note's duration is counted again. For every tonic, in both modes:
 * score = fit + half the tonic's share + 0.15 when the line ends on that tonic.
 * A winner needs at least three notes, fit ≥ 0.8, and a margin of 0.12 over the runner-up.
 */
export function estimateMelodyKey(events: PitchEvent[]): MelodyKey | null {
  return estimateShifted(events, 0)
}

function estimateShifted(events: PitchEvent[], shift: number): MelodyKey | null {
  if (events.length < 3) return null
  const weight = new Array<number>(12).fill(0)
  let total = 0
  for (const e of events) {
    const d = dur(e)
    weight[pcOf(e.midiNote + shift)] += d
    total += d
  }
  const ordered = events.map((e, i) => ({ e, i })).sort((a, b) => a.e.startTime - b.e.startTime || a.i - b.i)
  const final = ordered[ordered.length - 1].e
  const extra = dur(final)
  weight[pcOf(final.midiNote + shift)] += extra
  total += extra
  if (total <= 0) return null
  const finalPc = pcOf(final.midiNote + shift)

  let best: (MelodyKey & { score: number }) | null = null
  let second = -Infinity
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const mode of ['major', 'minor'] as const) {
      const steps = mode === 'major' ? MAJOR : MINOR
      let onScale = 0
      for (const step of steps) onScale += weight[(tonic + step) % 12]
      const fit = onScale / total
      const score = fit + 0.5 * (weight[tonic] / total) + (finalPc === tonic ? 0.15 : 0)
      if (!best || score > best.score) {
        if (best) second = best.score
        best = { tonicPc: tonic, mode, fit, score }
      } else if (score > second) second = score
    }
  }
  if (!best || best.fit < MIN_FIT || best.score - second < MIN_MARGIN) return null
  return { tonicPc: best.tonicPc, mode: best.mode, fit: best.fit }
}

/** Fifths of the major key on `tonicPc`, in −5…+6 (7×fifths ≡ tonic mod 12). */
function fifthsFor(tonicPc: number): number {
  let f = (7 * pcOf(tonicPc)) % 12
  if (f > 6) f -= 12
  return f
}

/** Signature for a melody key. Minor uses the relative major (tonic + 3); fifths stay in −5…6. */
export function keySigForMelody(key: MelodyKey): KeySig {
  const majorTonic = key.mode === 'minor' ? pcOf(key.tonicPc + 3) : key.tonicPc
  return { fifths: fifthsFor(majorTonic), mode: key.mode }
}

/**
 * Whole-take semitone, from the melody rather than the score signature. A diatonic line a
 * semitone away is also a clean scale, so fit alone ties. The cents break that tie only at the
 * coin flip (median |cents| ≥ 45): take that direction when it is a clear key and within 0.05
 * fit. Between 35¢ and 45¢ the search still runs, but an equally clean transposition loses — a
 * singer flat of the right notes stays. A shift the cents do not prefer has to fit 0.25 better.
 * No clear key on a reading → that reading loses.
 */
function chooseShift(events: PitchEvent[]): number {
  const measured = events.filter(e => typeof e.cents === 'number')
  if (measured.length < 3) return 0
  const total = measured.reduce((s, e) => s + dur(e), 0)
  if (total <= 0) return 0
  const byAbs = [...measured].sort((a, b) => Math.abs(a.cents!) - Math.abs(b.cents!))
  let acc = 0
  const medianAbs = Math.abs(byAbs.find(e => (acc += dur(e)) >= total / 2)!.cents!)
  if (medianAbs <= AMBIGUOUS_CENTS) return 0

  const signed = measured.reduce((s, e) => s + e.cents! * dur(e), 0)
  if (signed === 0) return 0
  const lean = signed < 0 ? -1 : 1
  const reading = (shift: number) => estimateShifted(events, shift)
  const fit0 = reading(0)?.fit ?? 0
  const toward = reading(lean)
  const leanMin = medianAbs >= HALFWAY_CENTS ? fit0 - TIE_FIT : fit0 + MIN_FIT_GAIN
  if (toward && toward.fit >= leanMin) return lean
  const away = reading(-lean)
  if (away && away.fit >= fit0 + MIN_FIT_GAIN) return -lean
  return 0
}

function shiftEvents(events: PitchEvent[], shift: number): PitchEvent[] {
  if (shift === 0) return events
  return events.map(e => ({
    ...e,
    midiNote: e.midiNote + shift,
    ...(typeof e.cents === 'number' ? { cents: e.cents - 100 * shift } : {}),
    ...(typeof e.relCents === 'number' ? { relCents: e.relCents - 100 * shift } : {}),
  }))
}

/**
 * Pitch correction for a take. The key is estimated from the notes. The score signature is not
 * consulted and is not returned; spelling stays with the signature on the score. When no key
 * wins, snap is skipped and the (possibly unshifted) pitches are returned as they are.
 */
export function correctToMelodyKey(events: PitchEvent[]): PitchEvent[] {
  const shifted = shiftEvents(events, chooseShift(events))
  const key = estimateMelodyKey(shifted)
  if (!key) return shifted
  return snapToKey(shifted, keySigForMelody(key))
}
