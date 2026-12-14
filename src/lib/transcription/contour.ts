import type { PitchEvent } from '../../types/audio'
import type { Cues } from './cues'
import { calibrate, candidates, FEATURES } from './boundary'
import { clickPartials, type ClickSchedule } from './clicks'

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
  /** Optional articulation cues from the audio (cues.ts); with them, re-attacks are decided by the
   *  fitted boundary model instead of the level-dip rules. */
  cues?: Cues
  /** When the metronome clicked (it bleeds into the mic): masked from pitch, flagged to the boundary model. */
  clicks?: ClickSchedule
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

/** RMS level (dB) of each model frame (hop 256 at 22050 Hz, 512-sample window), aligned with
 *  `frameToTime` — model frames lose a few ms per 2 s window, so `f × HOP` drifts on long takes. */
export function frameEnergyDb(pcm: Float32Array, nFrames: number): Float64Array {
  const out = new Float64Array(nFrames)
  for (let f = 0; f < nFrames; f++) {
    const a = Math.max(0, Math.round(frameToTime(f) * SR)), b = Math.min(pcm.length, a + 2 * HOP)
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
  minBoundaryP?: number     // floor of the per-take articulation threshold (see profiles.ts)
}

const DEFAULTS: Required<DecodeOptions> = {
  voicedSalience: 0.3,
  sigma: 0.45,
  changeCost: 6,
  silenceCost: 3,
  minFrames: 4,
  minBoundaryP: 0.5,
}

export interface PitchCandidate { p: number; s: number }   // fractional MIDI, contour salience

const MAX_CANDIDATES = 3
const EXCLUDE_ST = 0.7

/**
 * Per frame: the strongest contour peak as a continuous pitch (fractional MIDI, NaN where none) and
 * its salience, plus up to 3 peak CANDIDATES (local maxima ≥ half the strongest). The decoder scores
 * notes against all candidates: with a 60 Hz mains hum in the room, the hum's peak (MIDI 34.4) was
 * measured winning the argmax for 2–3 frames at every vibrato trough, splitting held notes.
 */
export function framePitch(contours: number[][], exclude?: (t: number) => number[] | null): { pitch: Float64Array; salience: Float64Array; cands: PitchCandidate[][] } {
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
  const binMidi = (j: number) => MIDI_OFFSET + (j - CONTOUR_BIN_OFFSET) / BINS_PER_SEMI
  for (let t = 0; t < T; t++) {
    let row = contours[t]
    // bins on excluded pitches (a metronome click's partials while it sounds) are read as empty
    const ex = exclude?.(t)
    if (ex?.length) row = row.map((v, j) => (ex.some(x => Math.abs(binMidi(j) - x) <= EXCLUDE_ST) ? 0 : v))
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
    let v: number = c === 0 && s === 0 ? (prev ?? 0) : Math.atan2(s, c) / (2 * Math.PI)
    if (prev !== null) v = prev + wrap(v - prev)
    out.push(v)
    prev = v
  }
  // No re-centring: the key is anchored where the take STARTS (first estimate is within ±50¢).
  // Re-centring on the whole-take median would transpose a singer who drifts past −50¢.
  return out
}

const OCTAVE_COST = 4

/**
 * Attack phase. Singers often start a note off-pitch and correct within ~100–150 ms (a flat start,
 * an overshoot past a leap, a slow settle). Frame by frame that is a different note, and it came out
 * as a 16th before the real one. Each note therefore gets a chain of ATTACK_FRAMES attack states,
 * entered only when the note is (with the usual entry cost), where the pitch may sit up to ~2
 * semitones off at a small per-frame cost. A real short note can't hide in it: the chain is shorter
 * than a written 16th at singing tempos, a note can't attack out of itself (a neighbour between two
 * equal notes stays), and holding a stable pitch elsewhere is cheaper than the attack's cost.
 */
const ATTACK_FRAMES = 10          // ≈ 116 ms
const ATTACK_SIGMA = 1.2          // semitones
const ATTACK_FRAME_COST = 0.3

/**
 * Release phase, the attack's mirror: a voice falling off the end of a note, a wind player's pitch
 * sagging as the breath runs out, a string's pitch sliding as it decays. Entered only from the
 * note's held state, left only by leaving the note (to silence or another note), never back to held,
 * so a long stable pitch after it is still a new note.
 */
const RELEASE_FRAMES = 10         // ≈ 116 ms
const RELEASE_SIGMA = 1.2
const RELEASE_FRAME_COST = 0.3

export interface ViterbiResult {
  path: Int16Array        // per frame: 0 = silence, 1+i = MIDI 21+i
  attack: Uint8Array      // 1 where the frame is in its note's attack
  release: Uint8Array     // 1 where the frame is in its note's release
}

/** Viterbi over {0: silence, 1+i: MIDI 21+i held, then per note A attack and R release states}. */
export function viterbiNotes(cands: PitchCandidate[][], salience: ArrayLike<number>, tune: ArrayLike<number>, o: Required<DecodeOptions>): ViterbiResult {
  const T = cands.length
  const A = ATTACK_FRAMES, R = RELEASE_FRAMES
  const ATT0 = N_NOTES + 1
  const REL0 = ATT0 + N_NOTES * A
  const S = REL0 + N_NOTES * R
  const back = new Int16Array(T * S)
  let prev = new Float64Array(S)
  let cur = new Float64Array(S)
  const inv2s2 = 1 / (2 * o.sigma * o.sigma)
  const inv2s2a = 1 / (2 * ATTACK_SIGMA * ATTACK_SIGMA)
  const inv2s2r = 1 / (2 * RELEASE_SIGMA * RELEASE_SIGMA)
  const CAP = 8
  const order = Array.from({ length: N_NOTES }, (_, i) => i + 1)
  const att = (i: number, k: number) => ATT0 + i * A + k     // i = note index 0..N−1
  const rel = (i: number, k: number) => REL0 + i * R + k
  const leaveCost = new Float64Array(N_NOTES + 1)
  const leaveState = new Int16Array(N_NOTES + 1)
  for (let t = 0; t < T; t++) {
    const pv = Math.min(0.995, Math.max(0.005, 1 / (1 + Math.exp(-(salience[t] - o.voicedSalience) / 0.05))))
    const costVoiced = -Math.log(pv), costSil = -Math.log(1 - pv)
    const cs = cands[t]
    // a note may change to another from its held or attack states; it may fall SILENT from those
    // or its release (a release into the next note is a glide: absorbGlides' job, and letting the
    // chain do it swallowed real legato 16ths a semitone off)
    let silC = prev[0], silB = 0
    for (let s = 1; s <= N_NOTES; s++) {
      let c = prev[s], b = s
      for (let k = 0; k < A; k++) if (prev[att(s - 1, k)] < c) { c = prev[att(s - 1, k)]; b = att(s - 1, k) }
      leaveCost[s] = c
      leaveState[s] = b
      for (let k = 0; k < R; k++) if (prev[rel(s - 1, k)] < c) { c = prev[rel(s - 1, k)]; b = rel(s - 1, k) }
      if (t > 0 && c + o.silenceCost < silC) { silC = c + o.silenceCost; silB = b }
    }
    order.sort((x, y) => leaveCost[x] - leaveCost[y])

    cur[0] = silC + costSil
    back[t * S] = silB
    for (let s = 1; s <= N_NOTES; s++) {
      // best candidate for this note: pitch distance + how much weaker than the top peak it is
      const n = MIDI_OFFSET + s - 1
      let d = CAP, da = CAP, dr = CAP
      for (const c of cs) {
        const dp = (c.p - tune[t] - n) ** 2, w = -Math.log(c.s / salience[t])
        d = Math.min(d, dp * inv2s2 + w)
        da = Math.min(da, dp * inv2s2a + w)
        dr = Math.min(dr, dp * inv2s2r + w)
      }
      const emit = costVoiced + Math.min(CAP, d)
      const emitA = costVoiced + Math.min(CAP, da) + ATTACK_FRAME_COST
      const emitR = costVoiced + Math.min(CAP, dr) + RELEASE_FRAME_COST

      // entering the note (from silence, or a change from another note): held or attack
      let eb = 0, ec = 0
      if (t > 0) {
        ec = prev[0] + o.silenceCost
        // cheapest other note; a direct octave jump also pays OCTAVE_COST (harmonic-dominant
        // stretches must not flip the line an octave cheaply)
        for (const q of order) {
          if (leaveCost[q] + o.changeCost >= ec) break
          if (q === s) continue
          const fromNote = leaveCost[q] + o.changeCost + (Math.abs(Math.abs(q - s) - 12) <= 1 ? OCTAVE_COST : 0)
          if (fromNote < ec) { ec = fromNote; eb = leaveState[q] }
        }
      }

      // held: stay, end the attack, or enter directly
      let b = s, c = t > 0 ? prev[s] : 0
      for (let k = 0; k < A && t > 0; k++) if (prev[att(s - 1, k)] < c) { c = prev[att(s - 1, k)]; b = att(s - 1, k) }
      if (ec < c) { c = ec; b = eb }
      cur[s] = c + emit
      back[t * S + s] = b

      // attack frame 0 = entry; frame k = frame k−1 continued
      cur[att(s - 1, 0)] = ec + emitA
      back[t * S + att(s - 1, 0)] = eb
      for (let k = 1; k < A; k++) {
        cur[att(s - 1, k)] = (t > 0 ? prev[att(s - 1, k - 1)] : Infinity) + emitA
        back[t * S + att(s - 1, k)] = att(s - 1, k - 1)
      }

      // release frame 0 = out of held; frame k = frame k−1 continued
      cur[rel(s - 1, 0)] = (t > 0 ? prev[s] : Infinity) + emitR
      back[t * S + rel(s - 1, 0)] = s
      for (let k = 1; k < R; k++) {
        cur[rel(s - 1, k)] = (t > 0 ? prev[rel(s - 1, k - 1)] : Infinity) + emitR
        back[t * S + rel(s - 1, k)] = rel(s - 1, k - 1)
      }
    }
    ;[prev, cur] = [cur, prev]
  }
  const path = new Int16Array(T)
  const attack = new Uint8Array(T)
  const release = new Uint8Array(T)
  let s = 0
  for (let q = 1; q < S; q++) if (prev[q] < prev[s]) s = q
  for (let t = T - 1; t >= 0; t--) {
    path[t] = s >= REL0 ? 1 + Math.floor((s - REL0) / R) : s >= ATT0 ? 1 + Math.floor((s - ATT0) / A) : s
    attack[t] = s >= ATT0 && s < REL0 ? 1 : 0
    release[t] = s >= REL0 ? 1 : 0
    s = back[t * S + s]
  }
  return { path, attack, release }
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

/**
 * Legato re-articulation ("la-la", a glottal "ah-ah") often leaves the network's heads flat — no
 * onset peak, no activation dip — and shows only in the signal level: a V-shaped dip that recovers
 * on BOTH sides within ~90 ms. A sustained vowel varies < 0.5 dB frame to frame; an /l/ between two
 * vowels measured 8–11 dB after the 512-sample window's smoothing.
 */
const ENERGY_ONLY_DIP_DB = 8

function energyDips(e: ArrayLike<number>, a: number, b: number): number[] {
  const cuts: number[] = []
  for (let t = a + 4; t < b - 4; t++) {
    let isMin = true
    for (let k = t - 3; k <= t + 3 && isMin; k++) if (k !== t && k >= a && k < b && e[k] < e[t]) isMin = false
    if (!isMin) continue
    let pre = -Infinity, post = -Infinity
    for (let k = Math.max(a, t - LOOK); k < t; k++) pre = Math.max(pre, e[k])
    for (let k = t + 1; k <= Math.min(b - 1, t + LOOK); k++) post = Math.max(post, e[k])
    if (Math.min(pre, post) - e[t] >= ENERGY_ONLY_DIP_DB) cuts.push(t)
  }
  return cuts
}

/**
 * Many voices swell and fade with their vibrato (loudness tremolo): 6–12 dB, several times a
 * second, inside ONE held note — as deep as an /l/ between two "la"s. What tells them apart is
 * that tremolo repeats: a re-articulation is a dip clearly deeper than the note's typical dip.
 * The typical dip is the median depth of all the run's local level minima, so a note with steady
 * tone (ripple minima ≈ 0–1 dB) keeps every real re-attack.
 */
const DIP_STANDOUT = 1.8
const MIN_PIECE = 8               // frames (≈ 93 ms): shorter than any re-sung note

function dipDepth(e: ArrayLike<number>, a: number, b: number, t: number): number {
  let pre = -Infinity, post = -Infinity
  for (let k = Math.max(a, t - LOOK); k < t; k++) pre = Math.max(pre, e[k])
  for (let k = t + 1; k <= Math.min(b - 1, t + LOOK); k++) post = Math.max(post, e[k])
  return Math.min(pre, post) - e[t]
}

function typicalDip(e: ArrayLike<number>, a: number, b: number): number {
  const depths: number[] = []
  for (let t = a + 1; t < b - 1; t++) {
    let isMin = true
    for (let k = t - 3; k <= t + 3 && isMin; k++) if (k !== t && k >= a && k < b && e[k] < e[t]) isMin = false
    if (isMin) depths.push(dipDepth(e, a, b, t))
  }
  return depths.length ? median(depths) : 0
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
  const e = post.energyDb
  if (!e) return cuts
  const all = [...cuts]
  for (const t of energyDips(e, a, b)) if (all.every(c => Math.abs(c - t) >= 4)) all.push(t)
  const floor = DIP_STANDOUT * typicalDip(e, a, b)
  const kept: number[] = []
  for (const t of all.sort((x, y) => x - y)) {
    if (dipDepth(e, a, b, t) < floor) continue
    if (t - (kept.at(-1) ?? a) < MIN_PIECE || b - t < MIN_PIECE) continue
    kept.push(t)
  }
  return kept
}

/** [startFrame, endFrame (exclusive), midi, reattack?] — reattack: split from a same-pitch predecessor by a detected attack */
export type Segment = [number, number, number, boolean?]

/**
 * Re-join a note whose pitch track briefly dropped out (a breathy or croaky moment, noise, reverb).
 * With a level track the sound decides: a gap ≤ DROPOUT_MAX frames where the level stays within
 * DROPOUT_DIP_DB of the note (searched ±3 frames: a "la" trough straddles the cut) is one note — the onset head alone fires on vibrato, so it can't. A
 * consonant, breath or restart between repeated notes drops the level much further.
 * Without a level track: ≤ 3 frames and no onset at that pitch around the join.
 */
const DROPOUT_MAX = 14
const DROPOUT_DIP_DB = 6   // = SLUR_DIP_DB; a 12 dB "la" reads ≈ 9 dB on the smoothed level track

export function mergeDropouts(segs: Segment[], onsets: number[][], energyDb?: ArrayLike<number>, articulated?: (a: number, b: number) => boolean): Segment[] {
  const out: Segment[] = []
  for (const sg of segs) {
    const prev = out.at(-1)
    const gap = prev ? sg[0] - prev[1] : 0
    if (articulated && prev && prev[2] === sg[2] && gap > 0 && gap <= DROPOUT_MAX && articulated(prev[1] - 3, sg[0] + 3)) {
      out.push([sg[0], sg[1], sg[2], true])
      continue
    }
    if (energyDb && prev && prev[2] === sg[2] && gap > 0 && gap <= DROPOUT_MAX) {
      const lv: number[] = []
      for (let k = prev[0]; k < sg[1]; k++) if (k < prev[1] || k >= sg[0]) lv.push(energyDb[k])
      let lo = Infinity
      for (let k = Math.max(prev[0], prev[1] - 3); k < Math.min(sg[1], sg[0] + 3); k++) lo = Math.min(lo, energyDb[k])
      if (median(lv) - lo < DROPOUT_DIP_DB) { prev[1] = sg[1]; continue }
      out.push([sg[0], sg[1], sg[2], true])
      continue
    }
    if (!energyDb && prev && prev[2] === sg[2] && gap > 0 && gap <= 3) {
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

/**
 * The model hallucinates low notes (MIDI 26–41, salience up to 0.42) in near-silence: room noise,
 * the start of the buffer, the tail after the last note. Measured 42 dB below the sung level on
 * synthetic takes. Frames this far below the take's loud level are silence, whatever the model says.
 * The margin leaves ~30 dB for genuinely soft singing.
 */
const SILENCE_GATE_DB = 30

export function gateSilence(energyDb: ArrayLike<number>, pitch: Float64Array, salience: Float64Array, cands: PitchCandidate[][]) {
  const sorted = Array.from(energyDb).sort((a, b) => a - b)
  const loud = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
  for (let t = 0; t < salience.length; t++) {
    if ((energyDb[t] ?? -Infinity) < loud - SILENCE_GATE_DB) { salience[t] = 0; pitch[t] = NaN; cands[t] = [] }
  }
}

/**
 * Attack scoops: a singer sliding up (or falling) into a note from silence makes the decoder emit
 * a short (≈ 60 ms) note 1–3 semitones off, joined to the real one. `absorbGlides` can't see it —
 * there is no note before the scoop. A short attack segment whose pitch SWEEPS toward the joined
 * next note is part of that note: the note starts where the scoop did (that is when the singer
 * came in). A real short note before a step holds its pitch, so it stays — unless it is too short
 * to be a written note at all.
 */
export function absorbScoops(input: Segment[], pitch: ArrayLike<number>, tune: ArrayLike<number>): Segment[] {
  const segs = input.map(s => [...s] as Segment)
  const out: Segment[] = []
  const rel = (t: number) => pitch[t] - tune[t]
  for (let j = 0; j < segs.length; j++) {
    const sg = segs[j], next = segs[j + 1], prev = out.at(-1)
    const dir = next ? Math.sign(next[2] - sg[2]) : 0
    const isAttack = !prev || sg[0] - prev[1] >= 2     // after any audible gap (≥ ~23 ms)
    if (next && isAttack && sg[1] - sg[0] <= 10 && next[0] - sg[1] <= 2 && Math.abs(next[2] - sg[2]) <= 3 && dir !== 0) {
      const a = rel(sg[0]), b = rel(sg[1] - 1)
      const sweeps = !Number.isNaN(a) && !Number.isNaN(b) && (b - a) * dir >= 0.2
      // ≤ 6 frames (≈ 70 ms) is shorter than a written 16th at any singing tempo: absorbed outright
      if (sweeps || sg[1] - sg[0] <= 6) {
        segs[j + 1] = [sg[0], next[1], next[2], next[3]]
        continue
      }
    }
    out.push([...sg])
  }
  return out
}

/**
 * Release tails, the mirror of `absorbScoops`: a fall-off or sag longer than the release chain leaves
 * a short note 1–3 semitones off, joined to the real one and followed by silence. If its pitch keeps
 * moving AWAY from the note (≥ 0.2 st), or it is too short to be a written note at all, it is part of
 * the note. A real short last note before a rest holds its pitch, so it stays.
 */
export function absorbTails(input: Segment[], pitch: ArrayLike<number>, tune: ArrayLike<number>): Segment[] {
  const out: Segment[] = []
  const rel = (t: number) => pitch[t] - tune[t]
  for (let j = 0; j < input.length; j++) {
    const sg = input[j], prev = out.at(-1), next = input[j + 1]
    const endsInSilence = !next || next[0] - sg[1] >= 2
    if (prev && endsInSilence && !sg[3] && sg[1] - sg[0] <= 10 && sg[0] - prev[1] <= 2 && sg[2] !== prev[2] && Math.abs(sg[2] - prev[2]) <= 3) {
      const dir = Math.sign(sg[2] - prev[2])
      const x = rel(sg[0]), y = rel(sg[1] - 1)
      const sweeps = !Number.isNaN(x) && !Number.isNaN(y) && (y - x) * dir >= 0.2
      if (sweeps || sg[1] - sg[0] <= 6) { prev[1] = sg[1]; continue }
    }
    out.push([...sg])
  }
  return out
}

/**
 * Slow wander: a long note drifting past the half-semitone boundary and back (±60¢ at 2–3 Hz) comes
 * out as flicker between two neighbours. A short piece a semitone from a joined neighbour whose own
 * pitch sits on the neighbour's side (median ≥ LEAN toward it) belongs to that neighbour. A real
 * note — even one sung 30¢ flat — sits nearer its own centre.
 */
const LEAN = 0.35                 // semitones
const WANDER_MAX = 25             // frames (≈ 290 ms)

export function absorbWander(input: Segment[], pitch: ArrayLike<number>, tune: ArrayLike<number>): Segment[] {
  const segs = input.map(s => [...s] as Segment)
  const lean = (sg: Segment) => {
    const rel: number[] = []
    for (let t = sg[0]; t < sg[1]; t++) {
      const r = pitch[t] - tune[t] - sg[2]
      if (!Number.isNaN(r) && Math.abs(r) < 1.5) rel.push(r)
    }
    return rel.length ? median(rel) : 0
  }
  const joined = (x: Segment, y: Segment) => y[0] - x[1] <= 2 && !y[3]
  for (let changed = true; changed;) {
    changed = false
    for (let j = 0; j < segs.length; j++) {
      const sg = segs[j]
      if (sg[1] - sg[0] > WANDER_MAX) continue
      const l = lean(sg)
      const prev = segs[j - 1], next = segs[j + 1]
      const toPrev = prev && joined(prev, sg) && Math.abs(prev[2] - sg[2]) === 1 && l * Math.sign(prev[2] - sg[2]) >= LEAN
      const toNext = next && joined(sg, next) && Math.abs(next[2] - sg[2]) === 1 && l * Math.sign(next[2] - sg[2]) >= LEAN
      if (toPrev && toNext && prev[2] === next[2]) {
        prev[1] = next[1]; segs.splice(j, 2)
      } else if (toPrev && (!toNext || prev[1] - prev[0] >= next[1] - next[0])) {
        prev[1] = sg[1]; segs.splice(j, 1)
      } else if (toNext) {
        segs[j + 1] = [sg[0], next[1], next[2], sg[3]]; segs.splice(j, 1)
      } else continue
      changed = true
      j--
    }
  }
  return segs
}

/**
 * Every level rule compares levels within the take (dB differences = ratios), so input gain cancels.
 * Steady background noise does not: it fills dips in (a 12 dB "la" reads 8.7 dB clean, 7.8 dB with
 * noise 14 dB below the voice). Subtract the take's noise floor in power first — the quiet end of
 * its level distribution (recordings include the count-in), but never above NOISE_CAP_DB below the
 * loud level: an upload with no silence has soft singing there, not noise, and only deepens dips
 * that are already ≥ 12 dB.
 */
const NOISE_CAP_DB = 12

export function voiceLevelDb(energyDb: ArrayLike<number>): Float64Array {
  const sorted = Array.from(energyDb).sort((a, b) => a - b)
  if (!sorted.length) return Float64Array.from(energyDb)
  const pct = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]
  const noise = 10 ** (Math.min(pct(0.1), pct(0.95) - NOISE_CAP_DB) / 10)
  return Float64Array.from(energyDb, db => 10 * Math.log10(Math.max(10 ** (db / 10) - noise, noise / 100)))
}

/** Per-frame pitch, salience and candidates with near-silence gated out, plus the noise-subtracted
 *  level: what both the decoder and the articulation cues read. */
export function prepareFrames(post: Posteriors) {
  const energyDb = post.energyDb ? voiceLevelDb(post.energyDb) : undefined
  const clicks = post.clicks
  const { pitch, salience, cands } = framePitch(post.contours, clicks ? t => clickPartials(clicks, frameToTime(t)) : undefined)
  if (energyDb) gateSilence(energyDb, pitch, salience, cands)
  return { energyDb, pitch, salience, cands }
}

/** A boundary while a metronome click sounds must be near-certain: the click's own level rise and
 *  flux look like an attack, and the click bleed in real takes is louder than the eval can predict. */
const CLICK_BOUNDARY_P = 0.95
/** …and to cut a same-pitch run it also needs a level dip beyond the take's typical wobble (dB): the
 *  click supplies flux and rise by itself, but it can only fill a dip, never make one. */
const CLICK_CUT_DIP_REL = 3

/** Shortest piece a boundary may cut off a same-pitch run (≈ 105 ms, a 16th at 143 bpm): a bowed or
 *  breathy attack has a second burst ~100 ms in that is not a new note. */
const MIN_CUT_PIECE = 9
export function decodeMonophonic(post: Posteriors, opts: DecodeOptions = {}): PitchEvent[] {
  return monophonicDecoder(post, opts)(opts.minBoundaryP)
}

/**
 * The decode split at the articulation threshold: everything before it (pitch, tuning, Viterbi,
 * boundary candidates) runs once; the returned function segments for a given threshold floor, so
 * trying another source profile costs only the segmentation.
 */
export function monophonicDecoder(post: Posteriors, opts: DecodeOptions = {}): (minBoundaryP?: number) => PitchEvent[] {
  const o = { ...DEFAULTS, ...opts }
  const T = post.contours.length
  if (T === 0) return () => []
  const { energyDb, pitch, salience, cands } = prepareFrames(post)
  post = { ...post, energyDb }

  // tuning reference from confidently voiced frames, sampled every ~0.25 s and interpolated
  const samples: { t: number; pitch: number; w: number }[] = []
  // ±11 frames (≈ 130 ms) also averages out slow wander (±60¢ at 2.5 Hz), which otherwise pulls the
  // reference onto the half-semitone boundary. Measured: 10–12 all exact; ≥ 13 starts to absorb attacks.
  const smooth = smoothPitch(pitch, t => salience[t] >= 0.4, 11)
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

  const { path, attack, release } = viterbiNotes(cands, salience, tune, o)
  const cs = post.cues && energyDb
    ? candidates({ onsets: post.onsets, salience, pitch, level: energyDb, cues: post.cues, voicedSalience: o.voicedSalience, clicks: post.clicks, timeOf: frameToTime })
    : null

  return (minBoundaryP = o.minBoundaryP) => {
    // articulation boundaries from the audio cues (when given), thresholded per take
    let bounds: number[] | null = null    // articulations: decide slurred vs tongued pitch changes
    let cutAt: number[] | null = null     // the subset trusted to split a same-pitch run
    if (cs) {
      const thr = calibrate(cs, minBoundaryP)
      const onClick = FEATURES.indexOf('click'), dipRel = FEATURES.indexOf('dipRel')
      const kept = cs.filter(c => c.p >= (c.x[onClick] ? Math.max(thr, CLICK_BOUNDARY_P) : thr))
      bounds = kept.map(c => c.t)
      cutAt = kept.filter(c => !c.x[onClick] || c.x[dipRel] >= CLICK_CUT_DIP_REL).map(c => c.t)
    }
    const within = (ts: number[]) => (a: number, b: number) => ts.some(t => t >= a && t <= b)
    const articulated = bounds && within(bounds)
    const reattacked = cutAt && within(cutAt)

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
        const cuts = cutAt ? cutAt.filter(c => c - t >= MIN_CUT_PIECE && u - c >= MIN_CUT_PIECE) : reattacks(post, salience, bin, t, u)
        for (const c of cuts) {
          if (c - a < MIN_CUT_PIECE) continue
          segs.push([a, c, midi, re]); a = c; re = true
        }
        segs.push([a, u, midi, re])
      }
      t = u
    }
    segs = absorbWander(absorbTails(absorbScoops(absorbGlides(mergeDropouts(segs, post.onsets, energyDb, reattacked ?? undefined), pitch, tune), pitch, tune), pitch, tune), pitch, tune)
    const events: PitchEvent[] = []
    let prevSeg: Segment | null = null
    for (const sg of segs) {
      const [a, b, midi, reattack] = sg
      const len = b - a
      if (len < o.minFrames) continue
      const bin = midi - MIDI_OFFSET
      const slurredIn = !!prevSeg && a - prevSeg[1] <= 1 && prevSeg[2] !== midi &&
        (articulated ? !articulated(a - 3, a + 3) : !levelDipAt(post.energyDb, prevSeg[0], b, a))
      prevSeg = sg
      const { core, coreRel } = corePitch(sg, cands, tune, smooth, salience, attack, release)
      let amp = 0
      for (let t = a; t < b; t++) amp += near(post.frames[t], bin)
      events.push({
        midiNote: midi,
        startTime: frameToTime(a),
        endTime: frameToTime(b),
        amplitude: amp / len,
        ...(core ? { cents: Math.round((core - midi) * 100), relCents: Math.round((coreRel! - midi) * 100) } : {}),
        ...(reattack ? { reattack: true } : {}),
        ...(slurredIn ? { slurredIn: true } : {}),
      })
    }
    return events
  }
}

/**
 * A note's sung pitch: the weighted median of the frames it was decoded from, skipping the decoded
 * attack and release and the 2 outermost frames each side. Weight = salience, divided down where the
 * vibrato-cancelled pitch is still moving (a scoop or fall the chains didn't catch), so the stable
 * plateau decides however long the edges are. Falls back to all frames for a note that is all edge.
 */
const SLOPE_REF = 0.03   // semitones per frame (vibrato-cancelled): weight halves at this slope

function corePitch(sg: Segment, cands: PitchCandidate[][], tune: ArrayLike<number>, smooth: ArrayLike<number>, salience: ArrayLike<number>,
  attack: Uint8Array, release: Uint8Array): { core?: number; coreRel?: number } {
  const [a, b, midi] = sg
  const pick = (strict: boolean) => {
    const xs: { p: number; r: number; w: number }[] = []
    for (let t = a + (strict ? 2 : 0); t < b - (strict ? 2 : 0); t++) {
      if (strict && (attack[t] || release[t])) continue
      // the candidate this note was decoded from (nearest), not necessarily the frame's top peak
      let best = NaN
      for (const c of cands[t]) if (Math.abs(c.p - tune[t] - midi) < 1.5 && !(Math.abs(c.p - tune[t] - midi) >= Math.abs(best - tune[t] - midi))) best = c.p
      if (Number.isNaN(best)) continue
      const s0 = smooth[Math.max(a, t - 4)], s1 = smooth[Math.min(b - 1, t + 4)]
      const slope = Number.isNaN(s0) || Number.isNaN(s1) ? 0 : Math.abs(s1 - s0) / 8
      xs.push({ p: best, r: best - tune[t], w: Math.max(1e-3, salience[t]) / (1 + slope / SLOPE_REF) })
    }
    return xs
  }
  let xs = pick(true)
  if (xs.length < 3) xs = pick(false)
  if (!xs.length) return {}
  return { core: weightedMedian(xs.map(x => x.p), xs.map(x => x.w)), coreRel: weightedMedian(xs.map(x => x.r), xs.map(x => x.w)) }
}

function weightedMedian(xs: number[], ws: number[]): number {
  const idx = xs.map((_, i) => i).sort((i, j) => xs[i] - xs[j])
  const half = ws.reduce((s, w) => s + w, 0) / 2
  let acc = 0
  for (const i of idx) if ((acc += ws[i]) >= half) return xs[i]
  return xs[idx[idx.length - 1]]
}

/** A consonant or breath between two notes: the level around frame `t` drops ≥ SLUR_DIP_DB below
 *  the typical level of the two notes [a, b). Without a level track, assume articulated. */
const SLUR_DIP_DB = 6

function levelDipAt(e: ArrayLike<number> | undefined, a: number, b: number, t: number): boolean {
  if (!e) return true
  const lv: number[] = []
  for (let k = a; k < b; k++) lv.push(e[k])
  let lo = Infinity
  for (let k = Math.max(a, t - 2); k <= Math.min(b - 1, t + 2); k++) lo = Math.min(lo, e[k])
  return median(lv) - lo >= SLUR_DIP_DB
}
