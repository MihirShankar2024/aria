/**
 * Articulation boundaries inside sounding passages: where a player re-attacked (tongue, bow change,
 * re-strike, consonant) as opposed to a note simply continuing or the voice only moving pitch.
 *
 * Candidates are frames where any cue peaks (the model's onset head, SuperFlux, a level rise, a level
 * dip). Each gets a feature vector and a probability from a small model fitted offline on the
 * eval takes (scripts/transcription-eval/fit-boundaries.ts → boundaryModel.ts). The decision threshold
 * is then set per take (see `calibrate`): within one recording the candidate scores split into
 * "wobble" and "articulation", and where that split falls depends on the source and the room.
 */
import type { Cues } from './cues'
import { BOUNDARY_MODEL } from './boundaryModel'
import { nearClick, type ClickSchedule } from './clicks'

export const FEATURES = ['on', 'flux', 'fluxRel', 'rise', 'dip', 'dipRel', 'aperJump', 'salDip', 'pitchJump', 'gap', 'fluxSteady', 'riseSteady', 'click'] as const
export type FeatureName = typeof FEATURES[number]

export interface Candidate {
  t: number                   // model frame of the boundary (where the new note starts)
  x: number[]                 // features, in FEATURES order
  p: number                   // probability of an articulation
}

export interface BoundaryInput {
  onsets: number[][]          // T × 88 model onset head
  salience: ArrayLike<number> // contour peak per frame
  pitch: ArrayLike<number>    // fractional MIDI per frame (NaN unvoiced)
  level: ArrayLike<number>    // per-frame level (dB, noise floor removed: voiceLevelDb)
  cues: Cues
  voicedSalience: number
  /** Metronome clicks heard in the recording, and model frame → recording seconds. */
  clicks?: ClickSchedule
  timeOf?: (t: number) => number
}

const MIDI_OFFSET = 21
const median = (xs: number[]) => {
  if (!xs.length) return NaN
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** Onset-head activation at the frame's pitch (±1 bin), or anywhere if unvoiced. */
function onsetAt(inp: BoundaryInput, t: number): number {
  const row = inp.onsets[t]
  let p = inp.pitch[t]
  if (Number.isNaN(p)) for (let k = 1; k <= 4 && Number.isNaN(p); k++) p = inp.pitch[t + k] ?? NaN
  if (Number.isNaN(p)) return Math.max(...row)
  const bin = Math.round(p) - MIDI_OFFSET
  return Math.max(row[bin] ?? 0, row[bin - 1] ?? 0, row[bin + 1] ?? 0)
}

const isLocalMax = (v: ArrayLike<number>, t: number, r: number) => {
  for (let k = t - r; k <= t + r; k++) if (k !== t && k >= 0 && k < v.length && v[k] > v[t]) return false
  return true
}

/** Candidate frames inside sound: a cue peaks and the source is voiced on both sides. */
export function candidates(inp: BoundaryInput): Candidate[] {
  const T = inp.salience.length
  const voiced = (t: number) => (inp.salience[t] ?? 0) >= inp.voicedSalience
  const voicedNear = (a: number, b: number) => { for (let k = Math.max(0, a); k <= Math.min(T - 1, b); k++) if (voiced(k)) return true; return false }
  const on = Float64Array.from({ length: T }, (_, t) => onsetAt(inp, t))
  const negLevel = Float64Array.from(inp.level, v => -v)
  const hits: number[] = []
  for (let t = 3; t < T - 3; t++) {
    if (!voicedNear(t - 8, t - 1) || !voicedNear(t + 1, t + 8)) continue
    if ((on[t] >= 0.15 && isLocalMax(on, t, 3)) || (inp.cues.flux[t] > 0 && isLocalMax(inp.cues.flux, t, 3)) ||
        (inp.cues.rise[t] >= 2 && isLocalMax(inp.cues.rise, t, 3)) || isLocalMax(negLevel, t, 3)) hits.push(t)
  }
  // one candidate per cluster (cues for one event peak a few frames apart)
  const clusters: number[][] = []
  for (const t of hits) {
    const c = clusters.at(-1)
    if (c && t - c[c.length - 1] <= 3) c.push(t); else clusters.push([t])
  }
  const steady = steadyStats(inp)
  return clusters.map(c => {
    // place the boundary at the strongest level rise in the cluster (where the new sound starts)
    let t = c[0]
    for (const k of c) if (inp.cues.rise[k] > inp.cues.rise[t]) t = k
    const x = features(inp, on, t, steady)
    return { t, x, p: score(x) }
  })
}

/** Take-wide medians over voiced frames: what the cues look like when nothing happens. */
function steadyStats(inp: BoundaryInput) {
  const f: number[] = [], r: number[] = []
  for (let t = 0; t < inp.salience.length; t++) if ((inp.salience[t] ?? 0) >= inp.voicedSalience) { f.push(inp.cues.flux[t]); r.push(inp.cues.rise[t]) }
  return { flux: median(f) || 0, rise: median(r) || 0 }
}

function features(inp: BoundaryInput, on: Float64Array, t: number, steady: { flux: number; rise: number }): number[] {
  const T = inp.salience.length
  const win = (a: number, b: number, f: (k: number) => number, agg: (xs: number[]) => number) => {
    const xs: number[] = []
    for (let k = Math.max(0, a); k <= Math.min(T - 1, b); k++) { const v = f(k); if (!Number.isNaN(v)) xs.push(v) }
    return xs.length ? agg(xs) : NaN
  }
  const max = (xs: number[]) => Math.max(...xs), min = (xs: number[]) => Math.min(...xs)
  const voiced = (k: number) => (inp.salience[k] ?? 0) >= inp.voicedSalience
  const L = inp.level, cues = inp.cues

  const onMax = win(t - 2, t + 2, k => on[k], max)
  const flux = win(t - 2, t + 2, k => cues.flux[k], max)
  const fluxLocal = win(t - 40, t + 40, k => (voiced(k) ? cues.flux[k] : NaN), median)
  const rise = win(t - 2, t + 2, k => cues.rise[k], max)
  const lo = win(t - 3, t + 3, k => L[k], min)
  const pre = win(t - 10, t - 2, k => L[k], max), post = win(t + 2, t + 10, k => L[k], max)
  const dip = Math.max(0, Math.min(pre, post) - lo)
  const typical = localTypicalDip(L, t - 50, t + 50, voiced)
  const aperMax = win(t - 3, t + 3, k => cues.aper[k], max)
  const aperMed = win(t - 25, t + 25, k => cues.aper[k], median)
  const salMin = win(t - 3, t + 3, k => inp.salience[k], min)
  const salMax = win(t - 12, t + 12, k => inp.salience[k], max)
  const pBefore = win(t - 10, t - 3, k => inp.pitch[k], median), pAfter = win(t + 3, t + 10, k => inp.pitch[k], median)
  const pitchJump = Number.isNaN(pBefore) || Number.isNaN(pAfter) ? 0 : Math.min(3, Math.abs(pAfter - pBefore))

  // fine-level gap: ms within ±3 frames spent ≥ 20 dB under the louder side
  const k0 = Math.round(((t - 3) * 256) / 64), k1 = Math.round(((t + 4) * 256) / 64)
  let peakFine = -Infinity
  for (let k = Math.max(0, k0 - 40); k < Math.min(cues.fineDb.length, k1 + 40); k++) peakFine = Math.max(peakFine, cues.fineDb[k])
  let gapN = 0
  for (let k = Math.max(0, k0); k < Math.min(cues.fineDb.length, k1); k++) if (cues.fineDb[k] < peakFine - 20) gapN++

  return [
    onMax || 0,
    flux || 0,
    Math.log((flux + 0.2) / ((Number.isNaN(fluxLocal) ? 0 : fluxLocal) + 0.2)),
    rise || 0,
    dip || 0,
    dip - 1.8 * typical,
    Number.isNaN(aperMax) || Number.isNaN(aperMed) ? 0 : aperMax - aperMed,
    salMax > 0 && !Number.isNaN(salMin) ? 1 - salMin / salMax : 0,
    pitchJump,
    (gapN * 64 * 1000) / 22050,
    Math.log((flux + 0.2) / (steady.flux + 0.2)),
    (rise || 0) - steady.rise,
    inp.clicks && inp.timeOf && nearClick(inp.clicks, inp.timeOf(t)) >= 0 ? 1 : 0,
  ]
}

/** Median depth of the level's local minima inside sound. Silence (gated flat) would count as
 *  endless 0 dB "dips" and pull the median to 0 near a rest or the end of the take. */
function localTypicalDip(L: ArrayLike<number>, a: number, b: number, voiced: (t: number) => boolean): number {
  a = Math.max(1, a); b = Math.min(L.length - 1, b)
  const depths: number[] = []
  for (let t = a; t < b; t++) {
    if (!voiced(t)) continue
    let isMin = true
    for (let k = t - 3; k <= t + 3 && isMin; k++) if (k !== t && k >= a && k < b && L[k] < L[t]) isMin = false
    if (!isMin) continue
    let pre = -Infinity, post = -Infinity
    for (let k = Math.max(a, t - 8); k < t; k++) pre = Math.max(pre, L[k])
    for (let k = t + 1; k <= Math.min(b - 1, t + 8); k++) post = Math.max(post, L[k])
    depths.push(Math.min(pre, post) - L[t])
  }
  return depths.length ? Math.max(0, median(depths)) : 0
}

export interface BoundaryModel {
  mean: number[]; scale: number[]        // feature standardisation
  w1: number[][]; b1: number[]           // hidden layer (tanh), H × D
  w2: number[]; b2: number               // output (logistic)
}

/** A tiny MLP: cue interactions matter (a noise burst is an articulation only if the level moves
 *  with it; a breathy patch in a held note has flux and aperiodicity but no rise or dip). */
export function score(x: number[], model: BoundaryModel = BOUNDARY_MODEL): number {
  const z = x.map((v, i) => Math.max(-6, Math.min(6, (v - model.mean[i]) / model.scale[i])))
  let out = model.b2
  for (let h = 0; h < model.w1.length; h++) {
    let a = model.b1[h]
    for (let i = 0; i < z.length; i++) a += model.w1[h][i] * z[i]
    out += model.w2[h] * Math.tanh(a)
  }
  return 1 / (1 + Math.exp(-out))
}

/**
 * Per-take threshold. Candidate probabilities in one take are bimodal when the take has both
 * articulations and wobble; Otsu's split of the logits finds the valley. It may only RAISE the bar
 * (to MAX_P): on a real keyboard take, the valley sat between the many near-zero candidates and
 * everything else, and lowering the threshold to it let piano beating through as re-strikes.
 */
const MIN_P = 0.5, MAX_P = 0.8

export function calibrate(cands: Candidate[], minP = MIN_P): number {
  const z = cands.map(c => Math.log(Math.max(1e-6, c.p) / Math.max(1e-6, 1 - c.p))).sort((a, b) => a - b)
  if (z.length < 6) return minP
  let best = 0.5, bestVar = -1
  for (let i = 1; i < z.length; i++) {
    const w0 = i / z.length, w1 = 1 - w0
    const m0 = z.slice(0, i).reduce((s, v) => s + v, 0) / i
    const m1 = z.slice(i).reduce((s, v) => s + v, 0) / (z.length - i)
    const v = w0 * w1 * (m0 - m1) ** 2
    if (v > bestVar) { bestVar = v; best = 1 / (1 + Math.exp(-(z[i - 1] + z[i]) / 2)) }
  }
  return Math.min(MAX_P, Math.max(minP, best))
}
