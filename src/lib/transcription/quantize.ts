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
   *  null when there was none — the tempo and beat phase are then estimated from the take. */
  beatZeroSec: number | null
  /** Snap grid in sixteenth units: 1 = sixteenths (default), 2 = eighths. */
  grid?: 1 | 2
  /** For the metrical prior (where beats fall). Default 4/4. */
  timeSig?: TimeSig
}

export interface QuantizeResult {
  /** Onsets in sixteenths from the start of the first written BEAT: the first note keeps its
   *  place inside its beat (a 16th pickup gets three 16th rests), but whole beats and bars of
   *  silence before it are dropped — singers often take a while to settle in after the count-in.
   *  Lead-in rests beyond that are added by the user in the popup. */
  events: BeatEvent[]
  /** Recording time (s) of onset 0 — the start of the first written beat (A/B alignment). */
  startSec: number
  /** The performed tempo as decoded (median of the local tempo track), in quarter bpm. */
  tempo: number
  /** With a click: the singer + system lag behind the click that the decode settled on (s). */
  lagSec?: number
}

// ── model constants (tuned on synthesized sung takes: see scripts/transcription-eval) ──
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
const CLICK_LAG = 0.03            // s — typical singer + detector lag behind the click (first guess)
const MIN_LAG = -0.06, MAX_LAG = 0.25   // s — plausible lag after latency compensation
const LOOSE_PHASE_SD = 0.2        // s — click phase spread while the lag is still unknown
const CLICK_PHASE_SD = 0.05       // s — …once it has been measured from the take
const FIRST_PHASE_SCALE = 1.6     // the first attack is looser (settling in, scoops)
const CLICK_IOI_WEIGHT = 0.25     // with a click, absolute phase already scores each onset: the
                                  // inter-onset term would count the same timing error twice
                                  // (measured: ±45 ms jitter 14 → 25/50 exact, quarters 47 → 50/50)
const ABSORB_COST = 2             // nats to treat a detection as a glitch of the previous note…
const ABSORB_PER_UNIT = 5         // …plus this per sixteenth it lasted (real notes are expensive to drop)
const MAX_ABSORB = 2
// An off-pitch start held long enough to be decoded as its own note (a semitone flat for 100–150 ms)
// looks exactly like a real 16th by pitch. What gives it away: it is one unbroken sound with the
// note (the detector's `slurredIn`: no gap, no consonant dip), and it sits ON the beat with the
// real note a 16th later, a figure the metrical prior dislikes. Such a note is cheap to absorb into
// its start — the group keeps the start's onset and the long note's pitch. A real "dotted 8th + 16th"
// keeps its 16th: absorbing would drop the onset ON the beat, which saves nothing.
const CONTINUE_COST = 1
const CONTINUE_MAX_START = 0.18   // s — longest off-pitch start
const CONTINUE_MAX_SHARE = 0.6    // …and at most this share of the note it starts
const MAX_GAP_BARS = 8            // longest representable inter-onset interval
const POS_COST = { bar: 0, beat: 0.15, eighth: 0.9, sixteenth: 2.2 }
const ODD_GAP_COST = 0.6          // gaps of 5, 7, 9… sixteenths (only reachable via ties/rests)

/**
 * Seconds → beat grid, by Viterbi decoding of a metrical hidden Markov model (in the spirit of
 * Takeda's and Nakamura's rhythm HMMs). The hidden state of each kept onset is (position in the
 * bar, local tempo); an inter-onset interval of k grid steps is scored by how well k × tempo
 * explains the measured gap, how plausible the landing position is metrically (beats ≫ 8ths ≫
 * 16ths), how much the tempo had to drift, and — with a click — how close the onset is to that
 * grid position on the click. Decoding the whole take at once is what makes it robust where
 * snapping each onset to a fixed grid is not:
 *  - singers drift (±5 % over a phrase is normal); the tempo track follows them
 *  - a late or scooped FIRST attack no longer shifts every later note — no single note is the anchor
 *  - without a click the typed tempo is only a prior, so a wrong guess still decodes correctly
 *  - with a click every note is pulled to it, so timing errors can't accumulate along the take
 * Detector fragments that fit no grid position can be absorbed into the previous note.
 *
 * The lag between the click and the recorded voice (latency left after compensation, plus the
 * singer's habit) is measured from the take itself: a first pass trusts the click only loosely,
 * letting the metrical prior choose the reading; the median offset of that reading from the click
 * grid is the lag, and a second pass decodes against the click tightly with it.
 *
 * Lengths come from the onsets (legato: a note lasts until the next one) — detector offsets are
 * unreliable — except where the singer clearly stopped (see `noteLength`).
 */
export function quantize(notes: CleanNote[], opts: QuantizeOptions): QuantizeResult {
  const sorted = [...notes].sort((a, b) => a.startSec - b.startSec)
  if (sorted.length === 0) return { events: [], startSec: 0, tempo: opts.tempo }
  if (opts.beatZeroSec === null) return decode(sorted, opts, null).result
  const loose = decode(sorted, opts, { lag: CLICK_LAG, sd: LOOSE_PHASE_SD })
  const lag = Math.max(MIN_LAG, Math.min(MAX_LAG, loose.residualLag))
  return decode(sorted, opts, { lag, sd: CLICK_PHASE_SD }).result
}

function decode(sorted: CleanNote[], opts: QuantizeOptions, phase: { lag: number; sd: number } | null): { result: QuantizeResult; residualLag: number } {
  const grid = opts.grid ?? 1
  const ts = opts.timeSig ?? { beats: 4, beatType: 4 }
  const cap = Math.round(measureCapacity(ts) * 4)
  const compound = isCompound(ts)
  const beatUnits = (compound ? 48 : 16) / ts.beatType
  const click = phase !== null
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

  const N = sorted.length
  const on = sorted.map(n => n.startSec)
  let maxIoi = 0
  for (let j = 1; j < N; j++) maxIoi = Math.max(maxIoi, on[j] - on[Math.max(0, j - 1 - MAX_ABSORB)])
  const maxK = Math.min(MAX_GAP_BARS * cap, Math.max(2 * cap, Math.ceil((maxIoi / tau[0]) * 1.3) + 1))

  // Click phase: signed distance (units, circular over the bar) from onset j to grid position p.
  const phaseDist = (j: number, p: number) => {
    const u = (on[j] - phase!.lag - opts.beatZeroSec!) / unitSec0
    return ((u - p) % cap + cap * 1.5) % cap - cap / 2
  }
  const tCost = (r: number, sd: number) => ((T_DOF + 1) / 2) * Math.log(1 + (r * r) / (T_DOF * sd * sd))
  const phaseCost = click
    ? sorted.map((_, j) => new Float64Array(nP).map((_, p) => tCost(phaseDist(j, p) * unitSec0, phase!.sd)))
    : null
  const ioiWeight = click ? CLICK_IOI_WEIGHT : 1

  const dur = (n: CleanNote) => n.endSec - n.startSec
  const dropCost = sorted.map(n => ABSORB_COST + ABSORB_PER_UNIT * Math.min(4, dur(n) / unitSec0))
  const dropRange = (a: number, b: number) => { let c = 0; for (let x = a; x < b; x++) c += dropCost[x]; return c }
  // x continues the start x−1 (see CONTINUE_COST); only when that start was kept on an 8th-grid
  // position — a 16th on "e"/"a" moving to its neighbour is a written figure, not a wrong start
  const continues = sorted.map((n, x) => {
    const p = sorted[x - 1]
    return !!p && !!n.slurredIn && Math.abs(n.midi - p.midi) <= 2 && n.midi !== p.midi &&
      dur(p) <= CONTINUE_MAX_START && dur(p) <= CONTINUE_MAX_SHARE * dur(n)
  })
  // cost[j][s]: best cost with note j KEPT in state s. back: [prev kept index, prev state, k]
  const cost: Float64Array[] = []
  const back: Int32Array[] = []

  // First kept note: any of the first MAX_ABSORB+1 detections (earlier ones dropped as glitches),
  // at any grid position — the metrical prior (and the click, if any) decides where it falls.
  for (let j = 0; j < N; j++) { cost.push(new Float64Array(S).fill(Infinity)); back.push(new Int32Array(S * 3).fill(-1)) }
  const tempoSd = click ? CLICK_TEMPO_SD : FREE_TEMPO_SD
  for (let j = 0; j <= Math.min(MAX_ABSORB, N - 1); j++) {
    const lead = dropRange(0, j)
    for (let b = 0; b < nT; b++) {
      const tc = ((b - range) * lnStep) ** 2 / (2 * tempoSd ** 2)
      for (let p = 0; p < nP; p += grid) {
        const ph = click ? tCost(phaseDist(j, p) * unitSec0, phase!.sd * FIRST_PHASE_SCALE) : 0
        cost[j][st(p, b)] = lead + tc + ph + posCost[p]
      }
    }
  }

  for (let j = 1; j < N; j++) {
    const cj = cost[j], bj = back[j]
    const pj = phaseCost?.[j]
    for (let i = Math.max(0, j - 1 - MAX_ABSORB); i < j; i++) {
      const ci = cost[i]
      const ioi = on[j] - on[i]
      const absorbAny = dropRange(i + 1, j)
      const absorbOn8th = j > i + 1 && continues[i + 1] ? absorbAny - dropCost[i + 1] + CONTINUE_COST : absorbAny
      const jitter = i === 0 ? FIRST_JITTER_SEC : JITTER_SEC
      for (let b = 0; b < nT; b++) {
        const kc = ioi / tau[b]
        const kLo = Math.max(grid, Math.floor(kc * 0.7) - 1), kHi = Math.min(maxK, Math.ceil(kc * 1.3) + 1)
        for (let p = 0; p < nP; p += grid) {
          const c0 = ci[st(p, b)]
          if (c0 === Infinity) continue
          const absorb = p % 2 === 0 ? absorbOn8th : absorbAny
          for (let k = kLo - (kLo % grid); k <= kHi; k += grid) {
            if (k < grid) continue
            const p2 = (p + k) % nP
            const metric = posCost[p2] + (k >= 5 && k % 2 === 1 ? ODD_GAP_COST : 0) + (pj ? pj[p2] : 0)
            const driftSd = DRIFT_SD * Math.sqrt(Math.max(1, k / 4))
            for (let d = -MAX_STEP; d <= MAX_STEP; d++) {
              const b2 = b + d
              if (b2 < 0 || b2 >= nT) continue
              const t = Math.sqrt(tau[b] * tau[b2])
              const sd = Math.hypot(jitter, RATE_SD * k * t)
              const r = ioi - k * t
              const timing = ioiWeight * (tCost(r, sd) + Math.log(sd / JITTER_SEC))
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
    const tailAny = dropRange(j + 1, N)
    const tailOn8th = j + 1 < N && continues[j + 1] ? tailAny - dropCost[j + 1] + CONTINUE_COST : tailAny
    for (let s = 0; s < S; s++) {
      const c = cost[j][s] + (Math.floor(s / nT) % 2 === 0 ? tailOn8th : tailAny)
      if (c < best) { best = c; bestJ = j; bestS = s }
    }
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
  const barPos = path.map(x => Math.floor(x.s / nT))
  const lead = barPos[0] % beatUnits
  const pos: number[] = []
  path.forEach((x, n) => pos.push(n === 0 ? lead : pos[n - 1] + x.k))
  const localTau = path.map(x => tau[x.s % nT])

  // Each kept note owns the detections up to the next kept one (absorbed glitches).
  const groupEnd = (n: number) => (n + 1 < kept.length ? kept[n + 1] : N)
  const events: BeatEvent[] = kept.map((j, n) => {
    const members = sorted.slice(j, groupEnd(n))
    const main = members.reduce((a, m) => (m.endSec - m.startSec > a.endSec - a.startSec ? m : a))
    const soundEnd = Math.max(...members.map(m => m.endSec))
    const last = n + 1 >= kept.length
    const ioi = last ? null : pos[n + 1] - pos[n]
    const gapSec = last ? null : on[kept[n + 1]] - soundEnd
    // Flags ride the kept onset (`sorted[j]`), not a fragment absorbed into it.
    const keptNote = sorted[j]
    return {
      onset: fromUnits(pos[n]),
      length: fromUnits(noteLength(soundEnd - on[j], gapSec, localTau[n], ioi, grid)),
      pitches: [{ midi: main.midi }],
      confidence: Math.max(...members.map(m => m.confidence)),
      ...(keptNote.slurredIn ? { slurredIn: true } : {}),
      ...(keptNote.reattack ? { reattack: true } : {}),
    }
  })

  const tempos = localTau.map(t => 15 / t).sort((a, b) => a - b)
  const tempo = tempos[tempos.length >> 1]
  const startSec = on[kept[0]] - lead * localTau[0]
  let residualLag = 0
  if (click) {
    const rs = kept.map((j, n) => phaseDist(j, barPos[n]) * unitSec0 + phase!.lag).sort((a, b) => a - b)
    residualLag = rs[rs.length >> 1]
  }
  return { result: { events, startSec, tempo, ...(click ? { lagSec: phase!.lag } : {}) }, residualLag }
}

const SIMPLE = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32]
const MIN_REST = 2                // sixteenths: a shorter written rest is not worth it
const BREATH_SEC = 0.3            // s — a silence shorter than this is a breath, not a rest
const RELEASE_SEC = 0.12          // s — singers release ~this much before the written end
const LAST_SUSTAIN = 0.85         // the last note has no next onset: assume it sounded ~85 %

/**
 * A note's written length from what was heard: `soundSec` sounding, then `gapSec` of silence
 * before the next onset, which is `ioi` grid units later (null for the last note). Breaths and
 * consonants are roughly constant in SECONDS whatever the tempo, so the decision is too: legato
 * unless the silence is a real one (≥ BREATH_SEC, and still ≥ an eighth once the habitual early
 * release is given back to the note). Then the note takes the nearest SIMPLE value (q, 8th,
 * dotted q…) to sound + release, since that is what was meant. The last note: the nearest simple value.
 */
export function noteLength(soundSec: number, gapSec: number | null, unitSec: number, ioi: number | null, grid: number): number {
  const nearest = (est: number, cands: number[]) => cands.reduce((a, v) => (Math.abs(Math.log(v / est)) < Math.abs(Math.log(a / est)) ? v : a))
  if (ioi === null || gapSec === null) return nearest(soundSec / LAST_SUSTAIN / unitSec, SIMPLE.filter(v => v % grid === 0))
  const minRest = Math.max(grid, MIN_REST)
  if (gapSec < BREATH_SEC || (gapSec - RELEASE_SEC) / unitSec < minRest) return ioi
  return nearest((soundSec + RELEASE_SEC) / unitSec, [ioi, ...SIMPLE.filter(v => v % grid === 0 && v <= ioi - minRest)])
}
