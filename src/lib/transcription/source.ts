/**
 * Guess what made the sound from a first decode: plucked and struck notes decay all the way through
 * (no sustain), while voices and sustained instruments hold their level; a voice also wobbles in
 * pitch far more than a wind or a bow does.
 */
import type { PitchEvent } from '../../types/audio'
import { frameToTime } from './contour'
import type { SourceProfile } from './profiles'

export interface SourceStats {
  /** Median level slope through the notes' bodies (dB/s); plucked ≪ 0. */
  decayDbPerSec: number
  /** Median per-note spread of the pitch around its own median, in cents (vibrato, wobble). */
  wobbleCents: number
  notes: number
}

const MIN_NOTE_SEC = 0.25
const MIN_NOTES = 4
/** Instruments hold pitch within a few cents (eval: 1–6¢); real singing measured 14–20¢, synthetic vibrato 11–48¢. */
const STEADY_CENTS = 6
/** A struck or plucked note's body decays at −10 to −45 dB/s; sustained sources measured −7 to +5. */
const PLUCK_DECAY = -8

/**
 * Steady pitch + decaying level → plucked/struck; steady pitch + held level → a sustained instrument
 * (the wind profile; a bow without vibrato behaves the same). Anything that wobbles is treated as
 * a voice: a violinist's vibrato looks like a singer's, and the voice profile is the safe default.
 */
export function guessSource(s: SourceStats): SourceProfile {
  if (s.notes < MIN_NOTES || !(s.wobbleCents < STEADY_CENTS)) return 'voice'
  return s.decayDbPerSec < PLUCK_DECAY ? 'plucked' : 'wind'
}

export function sourceStats(events: PitchEvent[], level: ArrayLike<number>, pitch: ArrayLike<number>): SourceStats {
  const T = level.length
  const frameOf = (sec: number) => { let lo = 0, hi = T - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (frameToTime(m) < sec) lo = m + 1; else hi = m } return lo }
  const slopes: number[] = [], wobbles: number[] = []
  for (const e of events) {
    if (e.endTime - e.startTime < MIN_NOTE_SEC) continue
    const a = frameOf(e.startTime), b = frameOf(e.endTime)
    // skip the attack (first 60 ms) and the last 10 %
    const s = a + 5, u = b - Math.max(2, Math.round((b - a) * 0.1))
    if (u - s < 8) continue
    let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0
    const ps: number[] = []
    for (let t = s; t < u; t++) {
      const x = frameToTime(t), y = level[t]
      n++; sx += x; sy += y; sxx += x * x; sxy += x * y
      if (!Number.isNaN(pitch[t])) ps.push(pitch[t])
    }
    slopes.push((n * sxy - sx * sy) / (n * sxx - sx * sx))
    if (ps.length >= 8) {
      const m = median(ps)
      wobbles.push(100 * Math.sqrt(ps.reduce((acc, p) => acc + (p - m) ** 2, 0) / ps.length))
    }
  }
  return { decayDbPerSec: median(slopes), wobbleCents: median(wobbles), notes: slopes.length }
}

function median(xs: number[]): number {
  if (!xs.length) return NaN
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
