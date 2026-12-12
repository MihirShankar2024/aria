import type { PitchEvent } from '../../types/audio'

/**
 * Monophonic note decoding from Basic Pitch's raw posteriors.
 *
 * Basic Pitch's own note builder (`outputToNotesPoly`) is polyphonic and semitone-binned: on real
 * singing it fragments every note (vibrato makes the onset head fire mid-note and the 88-bin frame
 * posterior follow the INSTANTANEOUS pitch, so a held note with ±60¢ vibrato comes out as a chain
 * of alternating neighbour notes), and its 11-frame energy tolerance bridges the short gap between
 * repeated notes so a re-attack is indistinguishable from a split. We keep the network but decode
 * it as one voice:
 *
 *  1. per frame, a continuous f0 (fractional MIDI) from the 1/3-semitone contour head
 *  2. a slowly varying tuning reference, so a singer who is uniformly off — or drifts flat over
 *     a long take — still lands on the intended notes
 *  3. Viterbi over {silence, MIDI 21…108}: a note change must pay a fixed cost, so vibrato,
 *     scoops and portamento glides can't create notes, while a real change of pitch wins in a few
 *     frames
 *  4. same-pitch segments split at a real re-attack (onset peak preceded by an energy dip)
 *  5. each note's pitch = median of its contour, skipping the attack (scoop) and release (glide)
 *
 * Output is honest measurement: `midiNote` is the decoded note, `cents` its median deviation from
 * that note INCLUDING the tuning offset, so `midiNote + cents/100` is the sung pitch.
 */

export interface Posteriors {
  frames: number[][]    // T × 88   note activation
  onsets: number[][]    // T × 88   onset activation
  contours: number[][]  // T × 264  pitch salience, 3 bins per semitone from A0
  /** Optional per-frame signal level (dB, see `frameEnergyDb`) — the most reliable re-attack cue. */
  energyDb?: ArrayLike<number>
}

// Basic Pitch frame timing (mirrors @spotify/basic-pitch toMidi.ts modelFrameToTime).
const SR = 22050
const HOP = 256
const FPS = Math.floor(SR / HOP)
const ANNOT_N_FRAMES = FPS * 2
const AUDIO_N_SAMPLES = SR * 2 - HOP
const WINDOW_OFFSET = (HOP / SR) * (ANNOT_N_FRAMES - AUDIO_N_SAMPLES / HOP) + 0.0018
export const frameToTime = (f: number) => (f * HOP) / SR - WINDOW_OFFSET * Math.floor(f / ANNOT_N_FRAMES)

const MIDI_OFFSET = 21
const N_NOTES = 88
const BINS_PER_SEMI = 3
/**
 * The contour head peaks ONE bin (⅓ semitone) above where basic-pitch's `midiPitchToContourBin`
 * puts a note: measured on steady tones at A2, C4 and E5, ±0/25/50¢, the interpolated peak sat
 * +0.72…+1.03 bins (mean +0.88) high. Uncorrected, every note reads ≈ +33¢ sharp.
 */
export const CONTOUR_BIN_OFFSET = 1

/** RMS level (dB) of each model frame (hop 256 at 22050 Hz, 512-sample window). */
export function frameEnergyDb(pcm: Float32Array, nFrames: number): Float64Array {
  const out = new Float64Array(nFrames)
  for (let f = 0; f < nFrames; f++) {
    const a = f * HOP, b = Math.min(pcm.length, a + 2 * HOP)
    let e = 0
    for (let i = a; i < b; i++) e += pcm[i] * pcm[i]
    out[f] = 10 * Math.log10(e / Math.max(1, b - a) + 1e-10)
  }
  return out
}

export interface DecodeOptions {
  voicedSalience?: number   // contour peak at which a frame is 50 % likely voiced
  sigma?: number            // semitones: how far a frame may stray from its note (vibrato)
  changeCost?: number       // Viterbi cost of a note → different note change
  silenceCost?: number      // Viterbi cost of entering/leaving silence
  minFrames?: number        // shortest emitted segment
}

const DEFAULTS: Required<DecodeOptions> = {
  voicedSalience: 0.3,
  sigma: 0.45,
  changeCost: 6,
  silenceCost: 3,
  minFrames: 4,
}

export interface PitchCandidate { p: number; s: number }   // fractional MIDI, contour salience

const MAX_CANDIDATES = 3

/**
 * Per frame: the strongest contour peak as a continuous pitch (fractional MIDI, NaN where none) and
 * its salience, plus up to 3 peak CANDIDATES (local maxima ≥ half the strongest). The decoder scores
 * notes against all candidates: with a 60 Hz mains hum in the room, the hum's peak (MIDI 34.4) was
 * measured winning the argmax for 2–3 frames at every vibrato trough, splitting held notes.
 */
export function framePitch(contours: number[][]): { pitch: Float64Array; salience: Float64Array; cands: PitchCandidate[][] } {
  const T = contours.length
  const pitch = new Float64Array(T)
  const salience = new Float64Array(T)
  const cands: PitchCandidate[][] = []
  // Gaussian (log-parabolic) interpolation: on a slow glide it tracked f0 with −3¢ bias, 2.5¢ sd —
  // better than plain parabolic (4¢) or centroids.
  const L = (v: number) => Math.log(Math.max(v, 1e-6))
  const interp = (row: number[], j: number) => {
    const y0 = L(row[j - 1] ?? row[j]), l1 = L(row[j]), y2 = L(row[j + 1] ?? row[j])
    const den = y0 - 2 * l1 + y2
    const frac = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0
    return MIDI_OFFSET + (j + frac - CONTOUR_BIN_OFFSET) / BINS_PER_SEMI
  }
  for (let t = 0; t < T; t++) {
    const row = contours[t]
    let am = 0
    for (let j = 1; j < row.length; j++) if (row[j] > row[am]) am = j
    const top = row[am]
    salience[t] = top
    if (!(top > 0)) { pitch[t] = NaN; cands.push([]); continue }
    pitch[t] = interp(row, am)
    const peaks: PitchCandidate[] = []
    for (let j = 0; j < row.length; j++) {
      const v = row[j]
      if (v >= 0.5 * top && v >= (row[j - 1] ?? 0) && v > (row[j + 1] ?? 0)) peaks.push({ p: interp(row, j), s: v })
    }
    peaks.sort((a, b) => b.s - a.s)
    cands.push(peaks.slice(0, MAX_CANDIDATES))
  }
  return { pitch, salience, cands }
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const wrap = (x: number) => x - Math.round(x)   // → [−0.5, 0.5)

/**
 * Vibrato-cancelled pitch: the mean over ±`half` frames (≈ one vibrato period at 86 fps) of the
 * voiced frames near the window median. Tuning must be measured on THIS, not raw frames —
 * with ±50¢ vibrato the raw frames sit at the ±50¢ wrap point of any per-frame circular statistic.
 */
export function smoothPitch(pitch: Float64Array, voiced: (t: number) => boolean, half = 8): Float64Array {
  const out = new Float64Array(pitch.length).fill(NaN)
  for (let t = 0; t < pitch.length; t++) {
    if (!voiced(t) || Number.isNaN(pitch[t])) continue
    const win: number[] = []
    for (let k = Math.max(0, t - half); k <= Math.min(pitch.length - 1, t + half); k++) {
      if (voiced(k) && !Number.isNaN(pitch[k])) win.push(pitch[k])
    }
    // Reference = window median (a frame-relative test would drop the opposite vibrato extreme).
    const m = median(win)
    let s = 0, n = 0
    for (const p of win) if (Math.abs(p - m) < 1.2) { s += p; n++ }
    out[t] = s / n
  }
  return out
}

/**
 * Tuning reference (semitones, + = sharp) at each sample time. Each estimate is the weighted
 * CIRCULAR mean of the pitches' fractional parts within a Gaussian time window (vibrato and scoops
 * are roughly symmetric and average out; the circle handles the ±50¢ wrap), then the track is
 * UNWRAPPED over time so a singer drifting from −40¢ to −70¢ keeps being read in the original key
 * instead of jumping a semitone when the drift crosses −50¢.
 */
export function tuningTrack(
  samples: { t: number; pitch: number; w: number }[],
  times: number[],
  windowSec = 2.5,
): number[] {
  const out: number[] = []
  let prev: number | null = null
  for (const t0 of times) {
    let c = 0, s = 0
    for (const x of samples) {
      const g = x.w * Math.exp(-0.5 * ((x.t - t0) / windowSec) ** 2)
      if (g < 1e-4) continue
      const a = 2 * Math.PI * x.pitch
      c += g * Math.cos(a); s += g * Math.sin(a)
    }
    let v = c === 0 && s === 0 ? (prev ?? 0) : Math.atan2(s, c) / (2 * Math.PI)
    if (prev !== null) v = prev + wrap(v - prev)
    out.push(v)
    prev = v
  }
  // No re-centring: the key is anchored where the take STARTS (first estimate is within ±50¢).
  // Re-centring on the whole-take median would transpose a singer who drifts past −50¢.
  return out
}

/** Viterbi over {0: silence, 1+i: MIDI 21+i}. Returns the state per frame. */
export function viterbiNotes(cands: PitchCandidate[][], salience: ArrayLike<number>, tune: ArrayLike<number>, o: Required<DecodeOptions>): Int16Array {
  const T = cands.length
  const S = N_NOTES + 1
  const back = new Int16Array(T * S)
  let prev = new Float64Array(S)
  let cur = new Float64Array(S)
  const inv2s2 = 1 / (2 * o.sigma * o.sigma)
  const CAP = 8
  for (let t = 0; t < T; t++) {
    const pv = Math.min(0.995, Math.max(0.005, 1 / (1 + Math.exp(-(salience[t] - o.voicedSalience) / 0.05))))
    const costVoiced = -Math.log(pv), costSil = -Math.log(1 - pv)
    const cs = cands[t]
    // best previous note state (for changes)
    let bestN = 1
    for (let s = 2; s < S; s++) if (prev[s] < prev[bestN]) bestN = s
    for (let s = 0; s < S; s++) {
      let emit: number
      if (s === 0) emit = costSil
      else {
        // best candidate for this note: pitch distance + how much weaker than the top peak it is
        const n = MIDI_OFFSET + s - 1
        let d = CAP
        for (const c of cs) d = Math.min(d, (c.p - tune[t] - n) ** 2 * inv2s2 - Math.log(c.s / salience[t]))
        emit = costVoiced + Math.min(CAP, d)
      }
      let b = s, c = prev[s]
      if (t > 0) {
        if (s === 0) {
          const cc = prev[bestN] + o.silenceCost
          if (cc < c) { c = cc; b = bestN }
        } else {
          const fromSil = prev[0] + o.silenceCost
          if (fromSil < c) { c = fromSil; b = 0 }
          let alt = bestN
          if (alt === s) { // second best note
            alt = s === 1 ? 2 : 1
            for (let q = 1; q < S; q++) if (q !== s && prev[q] < prev[alt]) alt = q
          }
          const fromNote = prev[alt] + o.changeCost
          if (fromNote < c) { c = fromNote; b = alt }
        }
      }
      cur[s] = c + emit
      back[t * S + s] = b
    }
    ;[prev, cur] = [cur, prev]
  }
  const path = new Int16Array(T)
  let s = 0
  for (let q = 1; q < S; q++) if (prev[q] < prev[s]) s = q
  for (let t = T - 1; t >= 0; t--) { path[t] = s; s = back[t * S + s] }
  return path
}

/**
 * A note's activation in one frame: the max over its bin and both neighbours. A singer 50–80¢ off
 * (or wide vibrato) splits the 88-bin posterior between adjacent bins; reading one bin would see
 * false dips (→ false re-attacks) and a halved amplitude (→ dropped as "quiet" downstream).
 */
const near = (row: number[], bin: number) => Math.max(row[bin], row[bin - 1] ?? 0, row[bin + 1] ?? 0)

/**
 * Split a same-note run [a, b) at re-attacks. Candidate = an onset-head peak at the note (≥ 0.5) —
 * but vibrato also excites the onset head (peaks up to 0.93 were measured mid-note under ±90¢
 * vibrato), so a candidate must follow a DIP.
 *
 * With the signal level available (the normal case) the dip is in ENERGY: on 22 synthetic takes
 * every real repeated note (incl. legato humming, a flat bass "ee", dotted-rhythm pickups) dipped
 * ≥ 29 dB before its onset peak, while no vibrato/false peak dipped more than 7 dB. We cut at
 * ≥ 9 dB, where the posteriors also show some dip (`depth` < 0.7, below), at the energy minimum.
 *
 * Without energy, `depth` = (min/max of the note's frame activation) × (min/max of contour
 * salience), 8 frames before vs after the peak, decides alone: cut at < 0.25, or < 0.36 for an
 * onset ≥ 0.8. That separates moderate vibrato but not ±90¢ wobble (false peaks reached 0.28).
 */
const ONSET_MODERATE = 0.5
const ONSET_STRONG = 0.8
const ENERGY_DIP_DB = 9
const LOOK = 8

function dipAt(post: Posteriors, salience: ArrayLike<number>, bin: number, a: number, b: number, t: number): { ok: boolean; at: number } {
  const { frames, energyDb } = post
  const fr = (k: number) => near(frames[k], bin)
  let dip = Infinity, at = t, sMin = Infinity, eMin = Infinity, eAt = t
  for (let k = Math.max(a, t - LOOK); k <= t; k++) {
    if (fr(k) < dip) { dip = fr(k); at = k }
    sMin = Math.min(sMin, salience[k])
    if (energyDb && energyDb[k] < eMin) { eMin = energyDb[k]; eAt = k }
  }
  let after = 0, sMax = 0, eMax = -Infinity
  for (let k = t; k < Math.min(b, t + LOOK); k++) {
    after = Math.max(after, fr(k)); sMax = Math.max(sMax, salience[k])
    if (energyDb) eMax = Math.max(eMax, energyDb[k])
  }
  const depth = (dip / (after || 1)) * (sMin / (sMax || 1))
  if (energyDb) return { ok: eMax - eMin >= ENERGY_DIP_DB && depth < 0.7, at: eAt }
  const o = near(post.onsets[t], bin)
  return { ok: depth < 0.25 || (o >= ONSET_STRONG && depth < 0.36), at }
}

export function reattacks(post: Posteriors, salience: ArrayLike<number>, bin: number, a: number, b: number): number[] {
  const cuts: number[] = []
  const on = (k: number) => near(post.onsets[k], bin)
  for (let t = a + 3; t < b - 3; t++) {
    const o = on(t)
    if (o < ONSET_MODERATE || o < on(t - 1) || o < on(t + 1)) continue
    const d = dipAt(post, salience, bin, a, b, t)
    if (d.ok && d.at > a + 2 && d.at - (cuts.at(-1) ?? a) >= 4) cuts.push(d.at)
  }
  return cuts
}

/** [startFrame, endFrame (exclusive), midi, reattack?] — reattack: split from a same-pitch predecessor by a detected attack */
export type Segment = [number, number, number, boolean?]

/**
 * Re-join a note that the voicing briefly dropped out of (≤ 3 frames ≈ 35 ms — noise, reverb, a
 * beating mains-hum harmonic) when nothing re-attacked it: no onset at that pitch around the join.
 */
export function mergeDropouts(segs: Segment[], onsets: number[][]): Segment[] {
  const out: Segment[] = []
  for (const sg of segs) {
    const prev = out.at(-1)
    if (prev && prev[2] === sg[2] && sg[0] - prev[1] > 0 && sg[0] - prev[1] <= 3) {
      const bin = sg[2] - MIDI_OFFSET
      let on = 0
      for (let t = Math.max(0, prev[1] - 2); t < Math.min(onsets.length, sg[0] + 4); t++) on = Math.max(on, near(onsets[t], bin))
      if (on < ONSET_MODERATE) { prev[1] = sg[1]; continue }
      out.push([sg[0], sg[1], sg[2], true])   // short gap but re-attacked: a repeated note
      continue
    }
    out.push([...sg])
  }
  return out
}

/**
 * Portamento: a glide from A to B passes through the notes between, and the decoder sometimes
 * lingers long enough on one to emit it (≈ 50–60 ms on a 150 ms glide). A run of short (≤ 12
 * frames) joined segments, all strictly between their joined neighbours A and B, whose
 * pitch SWEEPS (≥ 0.6 st from first to last frame, towards B) is glide, not notes: each frame goes to
 * whichever of A/B it is closer to. A real fast run has stable pitch inside each note, so it stays.
 */
export function absorbGlides(segs: Segment[], pitch: ArrayLike<number>, tune: ArrayLike<number>): Segment[] {
  const out = segs.map(s => [...s] as Segment)
  const rel = (t: number) => pitch[t] - tune[t]
  // a glide may also cross a brief voicing dip, so "joined" tolerates ≤ 4 frames (≈ 46 ms)
  const joined = (x: Segment, y: Segment) => y[0] - x[1] <= 4
  const sweeps = (sg: Segment, dir: number) => {
    const a = rel(sg[0]), b = rel(sg[1] - 1)
    return !Number.isNaN(a) && !Number.isNaN(b) && (b - a) * dir >= 0.6
  }
  for (let j = 1; j < out.length - 1; j++) {
    const A = out[j - 1]
    let k = j
    while (k < out.length - 1 && out[k][1] - out[k][0] <= 12 && joined(out[k - 1], out[k])) k++
    // candidates j..k-1; B = out[k] must be joined to the chain too
    if (k === j || !joined(out[k - 1], out[k])) continue
    const B = out[k]
    const dir = Math.sign(B[2] - A[2])
    if (dir === 0) continue
    const chain = out.slice(j, k)
    const lo = Math.min(A[2], B[2]), hi = Math.max(A[2], B[2])
    if (!chain.every(sg => sg[2] > lo && sg[2] < hi && sweeps(sg, dir))) continue
    // boundary: first frame of the chain closer to B
    let cut = B[0]
    for (let t = chain[0][0]; t < B[0]; t++) {
      const p = rel(t)
      if (!Number.isNaN(p) && Math.abs(p - B[2]) < Math.abs(p - A[2])) { cut = t; break }
    }
    A[1] = Math.max(A[1], cut)
    B[0] = Math.min(B[0], cut)
    out.splice(j, k - j)
  }
  return out
}

export function decodeMonophonic(post: Posteriors, opts: DecodeOptions = {}): PitchEvent[] {
  const o = { ...DEFAULTS, ...opts }
  const T = post.contours.length
  if (T === 0) return []
  const { pitch, salience, cands } = framePitch(post.contours)

  // tuning reference from confidently voiced frames, sampled every ~0.25 s and interpolated
  const samples: { t: number; pitch: number; w: number }[] = []
  const smooth = smoothPitch(pitch, t => salience[t] >= 0.4)
  for (let t = 0; t < T; t++) if (!Number.isNaN(smooth[t])) samples.push({ t: frameToTime(t), pitch: smooth[t], w: salience[t] })
  const step = 22
  const grid: number[] = []
  for (let t = 0; t < T + step; t += step) grid.push(t)
  const tg = tuningTrack(samples, grid.map(frameToTime))
  const tune = new Float64Array(T)
  for (let t = 0; t < T; t++) {
    const i = Math.min(grid.length - 2, Math.floor(t / step))
    const x = (t - grid[i]) / step
    tune[t] = tg[i] * (1 - x) + tg[i + 1] * x
  }

  const path = viterbiNotes(cands, salience, tune, o)

  // runs of the same note state → segments, split at re-attacks
  let segs: Segment[] = []
  for (let t = 0; t < T;) {
    let u = t
    while (u < T && path[u] === path[t]) u++
    if (path[t] !== 0) {
      const midi = MIDI_OFFSET + path[t] - 1
      const bin = midi - MIDI_OFFSET
      let a = t
      let re = false
      for (const c of reattacks(post, salience, bin, t, u)) { segs.push([a, c, midi, re]); a = c; re = true }
      segs.push([a, u, midi, re])
    }
    t = u
  }
  segs = absorbGlides(mergeDropouts(segs, post.onsets), pitch, tune)

  const events: PitchEvent[] = []
  for (const [a, b, midi, reattack] of segs) {
    const len = b - a
    if (len < o.minFrames) continue
    const bin = midi - MIDI_OFFSET
    // stable part: skip up to 80 ms / 25 % of attack (scoops) and 15 % of release (glides)
    const skipA = Math.min(7, Math.floor(len * 0.25)), skipB = Math.floor(len * 0.15)
    const core: number[] = []
    for (let t = a + skipA; t < b - skipB; t++) {
      // the candidate this note was decoded from (nearest), not necessarily the frame's top peak
      let best = NaN
      for (const c of cands[t]) if (Math.abs(c.p - tune[t] - midi) < 1.5 && !(Math.abs(c.p - tune[t] - midi) >= Math.abs(best - tune[t] - midi))) best = c.p
      if (!Number.isNaN(best)) core.push(best)
    }
    let amp = 0
    for (let t = a; t < b; t++) amp += near(post.frames[t], bin)
    events.push({
      midiNote: midi,
      startTime: frameToTime(a),
      endTime: frameToTime(b),
      amplitude: amp / len,
      ...(core.length ? { cents: Math.round((median(core) - midi) * 100) } : {}),
      ...(reattack ? { reattack: true } : {}),
    })
  }
  return events
}
