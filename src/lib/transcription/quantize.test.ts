import { describe, it, expect } from 'vitest'
import { quantize, noteLength } from './quantize'
import { toUnits } from './notate'
import type { CleanNote } from './clean'

// 60 bpm: one beat = 1 s, a sixteenth = 0.25 s — easy to read.
const n = (midi: number, startSec: number, endSec: number): CleanNote => ({ midi, startSec, endSec, confidence: 0.9 })
const shape = (r: ReturnType<typeof quantize>) => r.events.map(e => [toUnits(e.onset), toUnits(e.length), e.pitches[0].midi])
const rhythm = (r: ReturnType<typeof quantize>) => r.events.map(e => [toUnits(e.onset), toUnits(e.length)])

/** Perform a rhythm (sixteenth units) at `bpm`, legato with a 40 ms breath gap, from `t0`, the
 *  last note released at ~85 % of its value; `warp` bends time (drift), `jitter` is added per onset. */
function perform(units: number[], bpm: number, o: { t0?: number; jitter?: number[]; warp?: (t: number) => number } = {}) {
  const u = 15 / bpm
  const warp = o.warp ?? ((t: number) => t)
  let pos = 0
  const ons = units.map((len, i) => { const t = (o.t0 ?? 0) + warp(pos * u) + (o.jitter?.[i % o.jitter.length] ?? 0); pos += len; return t })
  const end = (o.t0 ?? 0) + warp((pos - 0.15 * units[units.length - 1]) * u)
  return ons.map((t, i) => n(60 + (i % 5), t, i + 1 < ons.length ? ons[i + 1] - 0.04 : end))
}
const cumulative = (units: number[]) => units.map((_, i) => units.slice(0, i).reduce((a, b) => a + b, 0))

describe('quantize', () => {
  it('snaps jittered onsets to the sixteenth grid; legato lengths', () => {
    const res = quantize([n(60, 0.03, 0.95), n(62, 0.97, 1.9), n(64, 2.04, 3.98)], { tempo: 60, beatZeroSec: 0 })
    expect(shape(res)).toEqual([[0, 4, 60], [4, 4, 62], [8, 8, 64]])
  })

  it('a real silence becomes a rest; the note is rounded up for the early release', () => {
    // an eighth sung for 0.42 of its 0.5 s, then silence until beat 3
    const res = quantize([n(60, 0, 0.42), n(62, 2, 3)], { tempo: 60, beatZeroSec: 0 })
    expect(shape(res)).toEqual([[0, 2, 60], [8, 4, 62]])
  })

  it('a breath between connected notes is not a rest', () => {
    const res = quantize([n(60, 0, 0.85), n(62, 1, 1.8), n(64, 2, 3)], { tempo: 60, beatZeroSec: 0 })
    expect(rhythm(res)).toEqual([[0, 4], [4, 4], [8, 4]])
  })

  it('beat zero from the click maps time to beats', () => {
    // count-in of one 4/4 bar at 120 bpm = 2 s; first note sung on beat 1
    const res = quantize([n(67, 2.01, 2.49), n(69, 2.5, 3)], { tempo: 120, beatZeroSec: 2 })
    expect(shape(res)).toEqual([[0, 4, 67], [4, 4, 69]])
    expect(res.startSec).toBeCloseTo(2.01)
  })

  it('a pickup before beat zero still starts the melody at 0 (no leading rests)', () => {
    const res = quantize([n(60, -1, -0.02), n(65, 0, 2)], { tempo: 60, beatZeroSec: 0 })
    expect(shape(res)).toEqual([[0, 4, 60], [4, 8, 65]])
    expect(res.startSec).toBe(-1)
  })

  it('whole beats before the first note are trimmed; its place inside the beat is kept', () => {
    // entering on the "and" of beat 2 of bar 3: an eighth rest, not 2½ bars of them
    const res = quantize([n(60, 9.5, 10.5)], { tempo: 60, beatZeroSec: 0 })
    expect(shape(res)).toEqual([[2, 4, 60]])
    expect(res.startSec).toBeCloseTo(9)
  })

  it('a sixteenth pickup gets three sixteenth rests, then lands the next note on the beat', () => {
    // 90 bpm, pickup on the last 16th before the downbeat, then quarters
    const units = [1, 4, 4, 4, 4, 8]
    const res = quantize(perform(units, 90, { t0: 2 + 15 * (15 / 90) }), { tempo: 90, beatZeroSec: 2 })
    expect(rhythm(res).map(r => r[0])).toEqual([3, 4, 8, 12, 16, 20])
  })

  it('without a click the pickup\'s place in the beat comes from the metre', () => {
    const units = [1, 4, 4, 4, 4, 2, 2, 4, 4, 8]
    const res = quantize(perform(units, 100), { tempo: 100, beatZeroSec: null })
    expect(rhythm(res).map(r => r[0])).toEqual([3, 4, 8, 12, 16, 20, 22, 24, 28, 32])
  })

  it('a long rest (> 2 bars) does not shift what follows', () => {
    const notes = [n(60, 0, 0.55), n(62, 0.6, 1.15), n(64, 1.2, 1.75), n(65, 1.8, 2.35), n(67, 2.4, 2.9),
      n(65, 8.4, 8.95), n(64, 9.0, 9.55), n(62, 9.6, 10.2)]
    const res = quantize(notes, { tempo: 100, beatZeroSec: 0 })
    expect(rhythm(res).map(r => r[0])).toEqual([0, 4, 8, 12, 16, 56, 60, 64])
    expect(toUnits(res.events[4].length)).toBe(4)
  })

  it('a constant 150 ms lag behind the click (Bluetooth) is measured and removed', () => {
    const units = [4, 2, 2, 6, 2, 4, 4, 3, 1, 2, 2, 8, 4, 2, 2, 4, 4, 16]
    const res = quantize(perform(units, 100, { t0: 2.4 + 0.15, jitter: [0.02, -0.025, 0.01, -0.015, 0.025] }), { tempo: 100, beatZeroSec: 2.4 })
    expect(rhythm(res).map(r => r[0])).toEqual(cumulative(units))
    expect(res.lagSec).toBeGreaterThan(0.11)
    expect(res.lagSec).toBeLessThan(0.19)
  })

  it('loose timing against the click (±40 ms) still reads the written rhythm', () => {
    const units = [4, 2, 2, 6, 2, 4, 4, 3, 1, 2, 2, 8, 4, 2, 2, 4, 4, 16]
    const jitter = [0.035, -0.04, 0.02, -0.03, 0.04, -0.015, 0.03, -0.04, 0.01, 0.04, -0.035]
    const res = quantize(perform(units, 100, { t0: 2.4, jitter }), { tempo: 100, beatZeroSec: 2.4 })
    expect(rhythm(res).map(r => r[0])).toEqual(cumulative(units))
  })

  it('an off-pitch start on the beat, decoded as its own short note, joins the note it settles on', () => {
    // 60 bpm: each beat starts 0.15 s a semitone flat, then the real pitch
    const notes = [62, 64, 65, 67].flatMap((m, i) => [n(m - 1, i, i + 0.15), { ...n(m, i + 0.15, i + 0.95), slurredIn: true }])
    const res = quantize(notes, { tempo: 60, beatZeroSec: 0 })
    expect(shape(res)).toEqual([[0, 4, 62], [4, 4, 64], [8, 4, 65], [12, 4, 67]])
    // The slurredIn flag lived on the absorbed long note, not the kept onset.
    expect(res.events.every(e => !e.slurredIn)).toBe(true)
  })

  it('threads slurredIn and reattack from the kept onset', () => {
    const notes = [
      n(60, 0, 0.95),
      { ...n(62, 1, 1.95), slurredIn: true },
      { ...n(64, 2, 2.95), slurredIn: true },
    ]
    const res = quantize(notes, { tempo: 60, beatZeroSec: 0 })
    expect(shape(res)).toEqual([[0, 4, 60], [4, 4, 62], [8, 4, 64]])
    expect(res.events.map(e => e.slurredIn)).toEqual([undefined, true, true])
    expect(res.events.every(e => !e.reattack)).toBe(true)

    const reattacked = [
      n(60, 0, 0.95),
      { ...n(62, 1, 1.95), slurredIn: true },
      { ...n(60, 2, 2.95), reattack: true },
    ]
    const again = quantize(reattacked, { tempo: 60, beatZeroSec: 0 })
    expect(shape(again)).toEqual([[0, 4, 60], [4, 4, 62], [8, 4, 60]])
    expect(again.events[2].reattack).toBe(true)
    expect(again.events[2].slurredIn).toBeUndefined()
  })

  it('a real dotted 8th + semitone 16th keeps its 16th (the beat onset after it is not absorbed)', () => {
    const notes = [n(64, 0, 0.72), n(65, 0.75, 1), { ...n(64, 1, 1.95), slurredIn: true }, n(62, 2, 2.95)]
    const res = quantize(notes, { tempo: 60, beatZeroSec: 0 })
    expect(shape(res)).toEqual([[0, 3, 64], [3, 1, 65], [4, 4, 64], [8, 4, 62]])
  })

  it('a singer lagging the click by 70 ms is still on the beat', () => {
    const units = [4, 4, 2, 2, 4, 4, 4, 8]
    const res = quantize(perform(units, 100, { t0: 2.4 + 0.07 }), { tempo: 100, beatZeroSec: 2.4 })
    expect(rhythm(res)).toEqual(units.map((u, i) => [cumulative(units)[i], u]))
  })

  it('a short detector glitch is absorbed into its note', () => {
    const res = quantize([n(60, 0, 0.95), n(61, 0.95, 1.0), n(62, 1.0, 1.95), n(64, 2, 3)], { tempo: 60, beatZeroSec: null })
    expect(shape(res)).toEqual([[0, 4, 60], [4, 4, 62], [8, 4, 64]])
  })

  it('eighth grid option', () => {
    const res = quantize([n(60, 0, 0.3), n(62, 0.3, 0.75), n(64, 0.95, 1.5)], { tempo: 60, beatZeroSec: 0, grid: 2 })
    expect(rhythm(res)).toEqual([[0, 2], [2, 2], [4, 2]])
  })

  it('rushed and dragged quarter notes still read as quarters (±60 ms at 100 bpm)', () => {
    const beat = 0.6
    const jitter = [0.05, -0.06, 0.04, -0.05, 0.06, -0.04, 0.03, -0.06]
    const notes = jitter.map((j, i) => n(60 + i, i * beat + j, (i + 1) * beat + jitter[i + 1 < 8 ? i + 1 : 0] - 0.02))
    const res = quantize(notes, { tempo: 100, beatZeroSec: 0 })
    expect(res.events.map(e => toUnits(e.onset))).toEqual([0, 4, 8, 12, 16, 20, 24, 28])
    expect(res.events.slice(0, 7).every(e => toUnits(e.length) === 4)).toBe(true)
  })

  it('evenly spaced quarters with no click stay quarters (no dotted 8th + tied 16th)', () => {
    const res = quantize(perform([4, 4, 4, 4, 4, 4, 4, 4], 120), { tempo: 120, beatZeroSec: null })
    expect(rhythm(res)).toEqual([0, 4, 8, 12, 16, 20, 24, 28].map(o => [o, 4]))
  })

  it('a late, scooped first attack does not shift the rest of the melody', () => {
    const units = [4, 2, 2, 4, 4, 2, 2, 2, 2, 8]
    const notes = perform(units, 110)
    notes[0] = { ...notes[0], startSec: notes[0].startSec + 0.08 }
    const res = quantize(notes, { tempo: 110, beatZeroSec: null })
    expect(rhythm(res)).toEqual(units.map((u, i) => [cumulative(units)[i], u]))
  })

  it('follows a singer who speeds up 25 % over the take (tempo tracking)', () => {
    const units = Array(32).fill(4)
    const total = 32 * 4 * (15 / 100)
    // tempo ramps 100 → 125 bpm: t(τ) for a linear tempo ramp over nominal time
    const k = 0.25 / total
    const warp = (t: number) => Math.log(1 + k * t) / k
    const res = quantize(perform(units, 100, { warp }), { tempo: 100, beatZeroSec: null })
    expect(rhythm(res)).toEqual(units.map((u, i) => [i * 4, u]))
  })

  it('without a click a wrong typed tempo is corrected, and the sung tempo is reported', () => {
    const units = [4, 2, 2, 4, 4, 6, 2, 4, 4, 8]
    const res = quantize(perform(units, 120), { tempo: 104, beatZeroSec: null })
    expect(rhythm(res)).toEqual(units.map((u, i) => [cumulative(units)[i], u]))
    expect(res.tempo).toBeGreaterThan(116)
    expect(res.tempo).toBeLessThan(124)
  })

  it('dotted rhythms and syncopation decode exactly with human jitter', () => {
    const units = [6, 2, 3, 1, 4, 2, 4, 2, 4, 3, 1, 8]
    const jitter = [0.02, -0.02, 0.025, -0.01, 0.015, -0.025, 0.01, 0.02]   // ±25 ms
    const res = quantize(perform(units, 90, { jitter }), { tempo: 90, beatZeroSec: null })
    expect(rhythm(res)).toEqual(units.map((u, i) => [cumulative(units)[i], u]))
  })

  it('6/8: quarter–eighth lilt and dotted quarters', () => {
    const units = [4, 2, 4, 2, 6, 6, 2, 2, 2, 6]
    const res = quantize(perform(units, 120, { jitter: [0.02, -0.02, 0.03, -0.01] }), { tempo: 120, beatZeroSec: null, timeSig: { beats: 6, beatType: 8 } })
    expect(rhythm(res)).toEqual(units.map((u, i) => [cumulative(units)[i], u]))
  })
})

describe('noteLength', () => {
  const u100 = 0.15, u140 = 15 / 140   // a sixteenth at 100 / 140 bpm
  it('detached quarters (sounding 55–60 %) stay quarters: the gap is a breath', () => {
    expect(noteLength(0.33, 0.27, u100, 4, 1)).toBe(4)
    expect(noteLength(0.36, 0.24, u100, 4, 1)).toBe(4)
  })
  it('a 350 ms breath before the next half note is not a rest', () => {
    expect(noteLength(0.85, 0.35, u100, 8, 1)).toBe(8)
  })
  it('a 250 ms gap at 140 bpm is still a breath', () => {
    expect(noteLength(0.18, 0.25, u140, 4, 1)).toBe(4)
  })
  it('a quarter sung over a half-note gap: quarter + quarter rest', () => {
    expect(noteLength(0.6, 0.6, u100, 8, 1)).toBe(4)
  })
  it('a short staccato note on quarter spacing: eighth + eighth rest', () => {
    expect(noteLength(0.15, 0.45, u100, 4, 1)).toBe(2)
  })
  it('prefers simple values over odd lengths', () => {
    expect(noteLength(0.7, 1.1, u100, 12, 1)).toBe(6)   // not 5: a dotted quarter
  })
  it('the last note takes the nearest simple value', () => {
    expect(noteLength(13 * u100, null, u100, null, 1)).toBe(16)
    expect(noteLength(6.4 * u100, null, u100, null, 1)).toBe(8)
    expect(noteLength(2.8 * u100, null, u100, null, 2)).toBe(4)
  })
})
