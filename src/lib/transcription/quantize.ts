import { fromUnits } from './notate'
import type { CleanNote } from './clean'
import type { BeatEvent } from './types'
import type { TimeSig } from '../../types/score'
import { isCompound } from '../rests'
import { measureCapacity } from '../beats'

export interface QuantizeOptions {
  /** bpm (quarter note): the click's tempo, or the typed/tapped one — the centre of the search. */
  tempo: number
  /** Recording-clock time (s) of a downbeat (beat 1 after the count-in) when a click was used;
   *  null when there was none — the first note is then beat 1 and the tempo is estimated. */
  beatZeroSec: number | null
  /** Snap grid in sixteenth units: 1 = sixteenths (default), 2 = eighths. */
  grid?: 1 | 2
  /** For the metrical prior (where beats fall). Default 4/4. */
  timeSig?: TimeSig
}

export interface QuantizeResult {
  /** Onsets relative to the FIRST NOTE: the melody always starts at 0 (no leading rests) —
   *  singers often take a while to settle in after the count-in. Lead-in rests are added by
   *  the user in the popup when wanted. */
  events: BeatEvent[]
  /** Recording time (s) of the first written note's attack (A/B alignment). */
  startSec: number
  /** The performed tempo as decoded (median of the local tempo track), in quarter bpm. */
  tempo: number
}

// ── model constants (tuned on synthesized sung takes: see the transcription rhythm harness) ──
const TEMPO_STEP = 1.015          // ratio between neighbouring tempo states
const FREE_RANGE = 22             // ± states without a click (≈ ±39 %): the typed tempo is a hint
const CLICK_RANGE = 6             // ± states with a click (≈ ±9 %): singers follow the click
const FREE_TEMPO_SD = 0.12        // log-tempo prior around the typed tempo (no click)
const CLICK_TEMPO_SD = 0.03       // …around the click's tempo
const DRIFT_SD = 0.012            // log-tempo random walk per beat
const MAX_STEP = 2                // tempo states the track may move per note
const JITTER_SEC = 0.05           // timing noise of one inter-onset interval (two ~35 ms onsets)
const FIRST_JITTER_SEC = 0.09     // …the first one: singers settle in, first attacks scoop
const T_DOF = 4                   // Student-t timing errors: an outlier onset can't wreck the take
const RATE_SD = 0.035             // proportional timing noise (longer gaps are looser)
const CLICK_LAG = 0.03            // s — typical singer + detector lag behind the click
const CLICK_PHASE_SD = 0.09       // s — spread of that lag (incl. latency compensation error)
const ABSORB_COST = 2             // nats to treat a detection as a glitch of the previous note…
const ABSORB_PER_UNIT = 5         // …plus this per sixteenth it lasted (real notes are expensive to drop)
const MAX_ABSORB = 2
const SUSTAIN = 0.85              // singers hold a note for ~85 % of its written value before a rest
const POS_COST = { bar: 0, beat: 0.15, eighth: 0.9, sixteenth: 2.2 }
const ODD_GAP_COST = 0.6          // gaps of 5, 7, 9… sixteenths (only reachable via ties/rests)

/**
 * Seconds → beat grid, by Viterbi decoding of a metrical hidden Markov model (in the spirit of
 * Takeda's and Nakamura's rhythm HMMs). The hidden state of each kept onset is (position in the
 * bar, local tempo); an inter-onset interval of k grid steps is scored by how well k × tempo
 * explains the measured gap, how plausible the landing position is metrically (beats ≫ 8ths ≫
 * 16ths), and how much the tempo had to drift. Decoding the whole take at once is what makes it
 * robust where snapping each onset to a fixed grid is not:
 *  - singers drift (±5 % over a phrase is normal); the tempo track follows them
 *  - a late or scooped FIRST attack no longer shifts every later note — no single note is the anchor
 *  - without a click the typed tempo is only a prior, so a wrong guess still decodes correctly
 * Detector fragments that fit no grid position can be absorbed into the previous note.
 *
 * Lengths come from the onsets (legato: a note lasts until the next one) — detector offsets are
 * unreliable — except where the singer clearly stopped: a sound ending well before the next onset
 * becomes note + rest, the note rounded up for the habitual early release.
 */
export function quantize(notes: CleanNote[], opts: QuantizeOptions): QuantizeResult {
  const sorted = [...notes].sort((a, b) => a.startSec - b.startSec)
  if (sorted.length === 0) return { events: [], startSec: 0, tempo: opts.tempo }
  const grid = opts.grid ?? 1
  const ts = opts.timeSig ?? { beats: 4, beatType: 4 }
  const cap = Math.round(measureCapacity(ts) * 4)
  const compound = isCompound(ts)
  const beatUnits = (compound ? 48 : 16) / ts.beatType
  const click = opts.beatZeroSec !== null
  const range = click ? CLICK_RANGE : FREE_RANGE
  const nT = 2 * range + 1
  const unitSec0 = 15 / opts.tempo
  const tau = Array.from({ length: nT }, (_, b) => unitSec0 * TEMPO_STEP ** (b - range))
  const nP = cap
  const S = nP * nT
  const st = (p: number, b: number) => p * nT + b

  const posCost = new Float64Array(nP).map((_, p) => {
    if (p % grid !== 0) return Infinity
    if (p === 0) return POS_COST.bar
    if (p % beatUnits === 0) return POS_COST.beat
    if (p % 2 === 0) return POS_COST.eighth
    return POS_COST.sixteenth
  })
  const lnStep = Math.log(TEMPO_STEP)
  const maxK = Math.max(2 * cap, 32)

  const N = sorted.length
  const on = sorted.map(n => n.startSec)
  const dropCost = sorted.map(n => ABSORB_COST + ABSORB_PER_UNIT * Math.min(4, (n.endSec - n.startSec) / unitSec0))
  const dropRange = (a: number, b: number) => { let c = 0; for (let x = a; x < b; x++) c += dropCost[x]; return c }
  // cost[j][s]: best cost with note j KEPT in state s. back: [prev kept index, prev state, k]
  const cost: Float64Array[] = []
  const back: Int32Array[] = []

  // First kept note: any of the first MAX_ABSORB+1 detections (earlier ones dropped as glitches).
  for (let j = 0; j < N; j++) { cost.push(new Float64Array(S).fill(Infinity)); back.push(new Int32Array(S * 3).fill(-1)) }
  const tempoSd = click ? CLICK_TEMPO_SD : FREE_TEMPO_SD
  for (let j = 0; j <= Math.min(MAX_ABSORB, N - 1); j++) {
    const lead = dropRange(0, j)
    for (let b = 0; b < nT; b++) {
      const tc = ((b - range) * lnStep) ** 2 / (2 * tempoSd ** 2)
      if (!click) { cost[j][st(0, b)] = lead + tc; continue }
      const u = (on[j] - CLICK_LAG - opts.beatZeroSec!) / unitSec0
      for (let p = 0; p < nP; p += grid) {
        const d = ((u - p) % cap + cap * 1.5) % cap - cap / 2      // circular distance in units
        cost[j][st(p, b)] = lead + tc + (d * unitSec0) ** 2 / (2 * CLICK_PHASE_SD ** 2) + posCost[p]
      }
    }
  }

  for (let j = 1; j < N; j++) {
    const cj = cost[j], bj = back[j]
    for (let i = Math.max(0, j - 1 - MAX_ABSORB); i < j; i++) {
      const ci = cost[i]
      const ioi = on[j] - on[i]
      const absorb = dropRange(i + 1, j)
      const jitter = i === 0 ? FIRST_JITTER_SEC : JITTER_SEC
      for (let b = 0; b < nT; b++) {
        const kc = ioi / tau[b]
        const kLo = Math.max(grid, Math.floor(kc * 0.7) - 1), kHi = Math.min(maxK, Math.ceil(kc * 1.3) + 1)
        for (let p = 0; p < nP; p += grid) {
          const c0 = ci[st(p, b)]
          if (c0 === Infinity) continue
          for (let k = kLo - (kLo % grid); k <= kHi; k += grid) {
            if (k < grid) continue
            const p2 = (p + k) % nP
            const metric = posCost[p2] + (k >= 5 && k % 2 === 1 ? ODD_GAP_COST : 0)
            const driftSd = DRIFT_SD * Math.sqrt(Math.max(1, k / 4))
            for (let d = -MAX_STEP; d <= MAX_STEP; d++) {
              const b2 = b + d
              if (b2 < 0 || b2 >= nT) continue
              const t = Math.sqrt(tau[b] * tau[b2])
              const sd = Math.hypot(jitter, RATE_SD * k * t)
              const r = ioi - k * t
              const timing = ((T_DOF + 1) / 2) * Math.log(1 + (r * r) / (T_DOF * sd * sd)) + Math.log(sd / JITTER_SEC)
              const c = c0 + absorb + metric + (d * lnStep) ** 2 / (2 * driftSd ** 2) + timing
              const s2 = st(p2, b2)
              if (c < cj[s2]) { cj[s2] = c; bj[s2 * 3] = i; bj[s2 * 3 + 1] = st(p, b); bj[s2 * 3 + 2] = k }
            }
          }
        }
      }
    }
  }

  // Final kept note: one of the last MAX_ABSORB+1 detections (trailing ones absorbed).
  let bestJ = -1, bestS = -1, best = Infinity
  for (let j = Math.max(0, N - 1 - MAX_ABSORB); j < N; j++) {
    const tail = dropRange(j + 1, N)
    for (let s = 0; s < S; s++) if (cost[j][s] + tail < best) { best = cost[j][s] + tail; bestJ = j; bestS = s }
  }

  // Backtrace → kept notes with absolute unit positions and local tempo.
  const path: { j: number; s: number; k: number }[] = []
  for (let j = bestJ, s = bestS; j >= 0 && s >= 0;) {
    const i = back[j][s * 3], ps = back[j][s * 3 + 1], k = back[j][s * 3 + 2]
    path.push({ j, s, k })
    j = i; s = ps
  }
  path.reverse()
  const kept = path.map(x => x.j)
  const pos: number[] = []
  path.forEach((x, n) => pos.push(n === 0 ? 0 : pos[n - 1] + x.k))
  const localTau = path.map(x => tau[x.s % nT])

  // Each kept note owns the detections up to the next kept one (absorbed glitches).
  const groupEnd = (n: number) => (n + 1 < kept.length ? kept[n + 1] : N)
  const events: BeatEvent[] = kept.map((j, n) => {
    const members = sorted.slice(j, groupEnd(n))
    const main = members.reduce((a, m) => (m.endSec - m.startSec > a.endSec - a.startSec ? m : a))
    const soundEnd = Math.max(...members.map(m => m.endSec))
    const soundUnits = (soundEnd - on[j]) / localTau[n]
    const ioi = n + 1 < kept.length ? pos[n + 1] - pos[n] : null
    return {
      onset: fromUnits(pos[n]),
      length: fromUnits(noteLength(soundUnits, ioi, grid)),
      pitches: [{ midi: main.midi }],
      confidence: Math.max(...members.map(m => m.confidence)),
    }
  })

  const tempos = localTau.map(t => 15 / t).sort((a, b) => a - b)
  const tempo = tempos[tempos.length >> 1]
  // A/B alignment: the first note's actual attack (not a grid point — the singer may lag the click).
  const startSec = on[kept[0]]
  return { events, startSec, tempo }
}

const SIMPLE = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32]
const MIN_REST = 2                // sixteenths: a shorter silence is a breath, not a written rest

/**
 * A note's written length from its sounding length (in local grid units) and the gap to the next
 * onset. Legato unless the singer left a real silence — at least an eighth after rounding the sound
 * up for the habitual early release — and then the note takes the nearest SIMPLE value (q, 8th,
 * dotted q…), since that is what was meant. The last note: the nearest simple value.
 */
export function noteLength(soundUnits: number, ioi: number | null, grid: number): number {
  const est = soundUnits / SUSTAIN
  const nearest = (cands: number[]) => cands.reduce((a, v) => (Math.abs(Math.log(v / est)) < Math.abs(Math.log(a / est)) ? v : a))
  if (ioi === null) return nearest(SIMPLE.filter(v => v % grid === 0))
  const minRest = Math.max(grid, MIN_REST)
  const cands = [ioi, ...SIMPLE.filter(v => v % grid === 0 && v <= ioi - minRest)]
  return nearest(cands)
}
