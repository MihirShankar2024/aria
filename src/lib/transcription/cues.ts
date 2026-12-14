/**
 * Articulation cues measured straight from the audio, independent of the pitch model. The model's
 * own onset head and the level dip were tuned on singing; instruments articulate differently:
 *  - plucked/struck notes re-strike while the level is DECAYING: no dip, a sudden rise (`rise`)
 *  - tongued winds leave 15–40 ms gaps that a 23 ms level window smooths away (`fineDb`)
 *  - bow changes and consonants are bursts of noise with little level change (`aper`, `flux`)
 * All cues are ratios within the take (dB differences, log-magnitude differences), so input gain
 * cancels.
 */
import { frameToTime } from './contour'

const SR = 22050
export const FINE_HOP = 64          // 2.9 ms
const FINE_WIN = 256
const FFT_N = 1024                  // 46 ms
const FFT_HOP = 256                 // one model frame
const BANDS_PER_OCT = 24
const FLUX_LAG = 2                  // STFT frames (23 ms) between compared spectra
const RISE_PRE = 4, RISE_POST = 3   // fine frames each side (≈ 12 / 9 ms)

export interface Cues {
  /** Fine RMS level (dB, hop FINE_HOP), noise floor NOT removed. Index k centres at k·FINE_HOP + FINE_WIN/2. */
  fineDb: Float64Array
  /** Per model frame: SuperFlux onset strength (log-magnitude units, vibrato-suppressed). */
  flux: Float64Array
  /** Per model frame: the largest level rise (dB) across ~10 ms inside the frame's window. */
  rise: Float64Array
  /** Per model frame: aperiodicity at the frame's f0 lag (0 = periodic, ~1 = noise); NaN unvoiced. */
  aper: Float64Array
}

export function fineLevelDb(pcm: Float32Array): Float64Array {
  const n = Math.max(1, Math.ceil(pcm.length / FINE_HOP))
  const out = new Float64Array(n)
  for (let k = 0; k < n; k++) {
    const a = k * FINE_HOP, b = Math.min(pcm.length, a + FINE_WIN)
    let e = 0
    for (let i = a; i < b; i++) e += pcm[i] * pcm[i]
    out[k] = 10 * Math.log10(e / Math.max(1, b - a) + 1e-10)
  }
  return out
}

/** Fine frame index whose window centre is nearest time `sec`. */
export const fineAt = (sec: number) => Math.max(0, Math.round((sec * SR - FINE_WIN / 2) / FINE_HOP))
export const fineTime = (k: number) => (k * FINE_HOP + FINE_WIN / 2) / SR

// ── FFT (radix-2, in place) ──
function makeFft(n: number) {
  const rev = new Uint32Array(n)
  const bits = Math.log2(n)
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2)
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = -Math.sin((2 * Math.PI * i) / n) }
  return (re: Float64Array, im: Float64Array) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i]
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j, b = a + half
          const tr = re[b] * cos[k] - im[b] * sin[k], ti = re[b] * sin[k] + im[b] * cos[k]
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti
        }
      }
    }
  }
}

/**
 * SuperFlux (Böck & Widmer 2013): positive log-magnitude change on a 24-band/octave scale, where the
 * reference spectrum is first max-filtered across ±1 band so vibrato (a peak moving by a band or two)
 * adds nothing, while a new attack (energy appearing across many bands) does.
 * Returns one value per STFT frame j (centre j·FFT_HOP).
 */
function superFlux(pcm: Float32Array): Float64Array {
  const nFrames = Math.ceil(pcm.length / FFT_HOP)
  const fft = makeFft(FFT_N)
  const win = new Float64Array(FFT_N)
  for (let i = 0; i < FFT_N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_N)
  // bin → band (log scale from 40 Hz); bins below 40 Hz and above 8 kHz are ignored
  const bandOf = new Int32Array(FFT_N / 2).fill(-1)
  let nb = 0
  const bandIdx = new Map<number, number>()
  for (let k = 1; k < FFT_N / 2; k++) {
    const f = (k * SR) / FFT_N
    if (f < 40 || f > 8000) continue
    const b = Math.floor(BANDS_PER_OCT * Math.log2(f / 40))
    if (!bandIdx.has(b)) bandIdx.set(b, nb++)
    bandOf[k] = bandIdx.get(b)!
  }
  const mags: Float64Array[] = []
  const re = new Float64Array(FFT_N), im = new Float64Array(FFT_N)
  const frame = (j: number, out: Float64Array) => {
    const c = j * FFT_HOP - FFT_N / 2
    for (let i = 0; i < FFT_N; i++) { const s = c + i; out[i] = s >= 0 && s < pcm.length ? pcm[s] * win[i] : 0 }
  }
  let peak = 0
  // two real frames per complex FFT: frame j in re, j+1 in im; Z[k] and conj(Z[N−k]) separate them
  for (let j = 0; j < nFrames; j += 2) {
    frame(j, re)
    if (j + 1 < nFrames) frame(j + 1, im); else im.fill(0)
    fft(re, im)
    const m0 = new Float64Array(nb), m1 = new Float64Array(nb)
    for (let k = 1; k < FFT_N / 2; k++) {
      const b = bandOf[k]
      if (b < 0) continue
      const zr = re[k], zi = im[k], wr = re[FFT_N - k], wi = im[FFT_N - k]
      m0[b] += 0.5 * Math.sqrt((zr + wr) * (zr + wr) + (zi - wi) * (zi - wi))
      m1[b] += 0.5 * Math.sqrt((zi + wi) * (zi + wi) + (zr - wr) * (zr - wr))
    }
    for (let b = 0; b < nb; b++) peak = Math.max(peak, m0[b], m1[b])
    mags.push(m0)
    if (j + 1 < nFrames) mags.push(m1)
  }
  // log magnitude with a floor 60 dB under the take's peak: ratios only, so gain cancels
  const floor = peak * 1e-3 + 1e-12
  for (const m of mags) for (let b = 0; b < nb; b++) m[b] = Math.log10(m[b] + floor)
  const out = new Float64Array(nFrames)
  for (let j = FLUX_LAG; j < nFrames; j++) {
    const cur = mags[j], ref = mags[j - FLUX_LAG]
    let s = 0
    for (let b = 0; b < nb; b++) {
      const r = Math.max(ref[b], ref[b - 1] ?? -Infinity, ref[b + 1] ?? -Infinity)
      if (cur[b] > r) s += cur[b] - r
    }
    out[j] = s
  }
  return out
}

/**
 * Aperiodicity at lag τ = SR/f0: Σ(x[i] − x[i+τ])² / Σ(x[i]² + x[i+τ]²), minimised over τ ± 3 %.
 * 0 for a perfectly periodic frame, ≈ 1 for noise — consonants, tongue strikes, bow changes.
 */
function aperiodicity(pcm: Float32Array, a: number, f0Hz: number): number {
  const tau0 = SR / f0Hz
  const W = Math.max(512, Math.ceil(2 * tau0))
  let best = Infinity
  for (let tau = Math.floor(tau0 * 0.97); tau <= Math.ceil(tau0 * 1.03); tau++) {
    if (a + W + tau > pcm.length) break
    let d = 0, e = 0
    for (let i = a; i < a + W; i++) { const x = pcm[i], y = pcm[i + tau]; d += (x - y) * (x - y); e += x * x + y * y }
    if (e > 0) best = Math.min(best, d / e)
  }
  return Number.isFinite(best) ? best : NaN
}

/** Level rise (dB) from the ~12 ms up to fine frame k to the ~9 ms after it. */
function riseAt(fineDb: ArrayLike<number>, k: number): number {
  let lo = Infinity, hi = -Infinity
  for (let q = k - RISE_PRE; q <= k; q++) if (q >= 0 && q < fineDb.length) lo = Math.min(lo, fineDb[q])
  for (let q = k + 1; q <= k + RISE_POST; q++) if (q < fineDb.length) hi = Math.max(hi, fineDb[q])
  return hi > -Infinity && lo < Infinity ? hi - lo : 0
}

/** All cues on the model's frame grid (`frameToTime`). `pitch` = fractional MIDI per frame, NaN unvoiced. */
export function computeCues(pcm: Float32Array, nFrames: number, pitch: ArrayLike<number>): Cues {
  const fineDb = fineLevelDb(pcm)
  const sf = superFlux(pcm)
  const flux = new Float64Array(nFrames)
  const rise = new Float64Array(nFrames)
  const aper = new Float64Array(nFrames).fill(NaN)
  for (let t = 0; t < nFrames; t++) {
    const a = Math.max(0, Math.round(frameToTime(t) * SR))
    // the model frame's 512-sample window ≈ STFT frames centred inside it
    const j0 = Math.floor(a / FFT_HOP), j1 = Math.ceil((a + 512) / FFT_HOP)
    let f = 0
    for (let j = j0; j <= j1 && j < sf.length; j++) f = Math.max(f, sf[j])
    flux[t] = f
    const k0 = Math.floor(a / FINE_HOP), k1 = Math.ceil((a + 512) / FINE_HOP)
    let r = 0
    for (let k = k0; k <= k1; k++) r = Math.max(r, riseAt(fineDb, k))
    rise[t] = r
    const p = pitch[t]
    if (!Number.isNaN(p)) aper[t] = aperiodicity(pcm, a, 440 * 2 ** ((p - 69) / 12))
  }
  return { fineDb, flux, rise, aper }
}
