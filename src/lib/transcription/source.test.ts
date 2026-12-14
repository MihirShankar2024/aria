import { describe, it, expect } from 'vitest'
import { guessSource, sourceStats } from './source'
import { calibrate, type Candidate } from './boundary'
import { frameToTime } from './contour'
import type { PitchEvent } from '../../types/audio'

const T = 600
/** Four 1 s notes; per-frame level and pitch from the given shapes (t in seconds into the note). */
function take(level: (t: number) => number, wobbleSt: number) {
  const events: PitchEvent[] = [0, 1, 2, 3].map(i => ({ midiNote: 60 + i, startTime: 0.2 + i * 1.2, endTime: 1.2 + i * 1.2, amplitude: 1 }))
  const lv = new Float64Array(T).fill(-80), pitch = new Float64Array(T).fill(NaN)
  for (let f = 0; f < T; f++) {
    const sec = frameToTime(f)
    const e = events.find(n => sec >= n.startTime && sec < n.endTime)
    if (!e) continue
    lv[f] = level(sec - e.startTime)
    pitch[f] = e.midiNote + wobbleSt * Math.sin(2 * Math.PI * 5.5 * sec)
  }
  return sourceStats(events, lv, pitch)
}

describe('source guess', () => {
  it('a steady pitch that decays through the note is plucked or struck', () => {
    const s = take(t => -20 - 25 * t, 0.01)
    expect(s.decayDbPerSec).toBeCloseTo(-25, 0)
    expect(guessSource(s)).toBe('plucked')
  })
  it('a steady pitch that holds its level is a sustained instrument', () => {
    expect(guessSource(take(() => -20, 0.01))).toBe('wind')
  })
  it('vibrato reads as a voice, decaying or not', () => {
    expect(guessSource(take(() => -20, 0.3))).toBe('voice')
    expect(guessSource(take(t => -20 - 25 * t, 0.3))).toBe('voice')
  })
  it('too few long notes to tell falls back to voice', () => {
    expect(guessSource({ decayDbPerSec: -30, wobbleCents: 1, notes: 2 })).toBe('voice')
  })
})

describe('per-take articulation threshold', () => {
  const cands = (ps: number[]): Candidate[] => ps.map((p, t) => ({ t, x: [], p }))
  it('never drops below the profile floor, even when the valley sits lower', () => {
    const cs = cands([0.001, 0.002, 0.001, 0.002, 0.001, 0.2, 0.25, 0.3, 0.25])
    expect(calibrate(cs)).toBe(0.5)
    expect(calibrate(cs, 0.3)).toBe(0.3)
  })
  it('a take with too few candidates uses the floor', () => {
    expect(calibrate(cands([0.4, 0.9]), 0.3)).toBe(0.3)
  })
})
