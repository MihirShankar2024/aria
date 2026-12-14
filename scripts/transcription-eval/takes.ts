/**
 * Synthetic sung takes with ground truth, for the transcription eval. Each take is a harmonic,
 * voice-like tone line with controllable human imperfections (vibrato, scoops, detuning, drift,
 * jitter, breath noise, legato glides) and a known rhythm on a metronome grid.
 */

export const SR = 22050
/** Bump when `synth` changes, so cached model output is recomputed. */
export const SYNTH_VERSION = 3

export interface TruthNote {
  midi: number
  units: number          // written value incl. any following rest, in sixteenths
  rest?: number          // sixteenths of written rest at the end of `units`
  detune?: number        // cents this one note is sung off
}

export interface Take {
  name: string
  notes: TruthNote[]
  bpm: number
  timeSig?: { beats: number; beatType: number }
  keyFifths?: number
  /** Sixteenths from the downbeat (beat zero) to the first note: a pickup / late entry. */
  startUnits?: number
  /** Fraction of a legato note's value that sounds (detached singing < 0.9). */
  sound?: number
  /** Silence (s) before each next note, overriding `sound` — a breath of fixed length. */
  breath?: number
  legato?: boolean
  glideMs?: number
  vib?: number                     // ±cents
  vibHz?: number
  scoop?: number                   // cents below at the attack
  scoopDur?: number
  cents?: (t: number, total: number) => number   // detuning over time
  harm?: number[]
  noise?: number
  jitter?: number                  // pitch random walk
  timingSd?: number                // s, per-onset human timing noise
  /** s: audio arrives this late relative to the click the singer heard (uncompensated latency). */
  latency?: number
  /** Off-pitch start, corrected: `cents` off held for `hold` s then fixed over `fix` s, or decaying
   *  with time constant `tau`. `overshoot`: off PAST the note in the direction of the leap. */
  attack?: { cents: number; hold?: number; fix?: number; tau?: number; overshoot?: boolean }
  /** dB peak-to-peak loudness tremolo, in step with the vibrato. */
  am?: number
  /** Slow pitch wander: ±cents at Hz. */
  wobble?: [number, number]
  /** Mid-note moment where the tone turns breathy (pitch hard to track, loudness kept), `dur` s at
   *  `at` (fraction of each note ≥ 0.3 s). */
  breathy?: { dur: number; at?: number }
  /** Overall input level (mic gain / distance), × amplitude. */
  gain?: number
  /** Steady background noise (room, fan, mic hiss), RMS amplitude; the voice is ≈ 0.25 RMS. */
  room?: number
  /** Source family, for per-family summaries. Default voice. */
  family?: Family
  /** Every note after the first is re-articulated, whatever its pitch (tongue, bow change): a `gapMs`
   *  silence before it, and/or a `dipDb` level dip over `dipMs` around the join (with `legato`), plus
   *  a `burst` of noise (RMS × voice level) for `burstMs` at the attack. */
  artic?: { gapMs?: number; dipDb?: number; dipMs?: number; burst?: number; burstMs?: number }
  /** Struck/plucked: 3 ms attack with a 6 ms noisy transient, then exponential decay. */
  pluck?: { decayDbPerSec: number }
  /** End-of-note fall-off: pitch moves `cents` (quadratic) over the last `dur` s as the level fades out. */
  release?: { cents: number; dur: number }
  /** Breath sag: pitch flattens linearly by `cents` with the level over the last `dur` s. */
  sag?: { cents: number; dur: number }
  /** The app's metronome bleeding into the mic (triangle E5, A5 on downbeats, 50 ms decay), RMS-ish amplitude. */
  click?: number
}

export type Family = 'voice' | 'wind' | 'bowed' | 'plucked'

/** One sounding note as synthesised: seconds, and whether it was started by an articulation. */
export interface TruthSpan { midi: number; start: number; end: number; articulated: boolean }

export const MELODY = [60, 62, 64, 65, 67, 67, 65, 64, 62, 60, 69, 57, 64, 64, 62, 60]
const quarters = (midis: number[]): TruthNote[] => midis.map(midi => ({ midi, units: 4 }))
// 130 bpm quarters ≈ 0.46 s per note, sounding 91 %: the agents' original pitch takes.
const PITCH: Omit<Take, 'name'> = { notes: quarters(MELODY), bpm: 130, sound: 0.91 }
// Repeated pitches in quarters and 8ths: the articulation cases.
export const REPEATS: TruthNote[] = [[60, 4], [60, 4], [62, 2], [62, 2], [64, 4], [64, 2], [64, 2], [64, 4], [65, 4], [67, 2], [67, 2], [67, 2], [67, 2], [65, 4], [64, 4], [62, 4], [60, 8]]
  .map(([midi, units]) => ({ midi, units }))
export const SIXTEENTHS: TruthNote[] = [67, 67, 67, 67, 69, 69, 67, 67, 65, 65, 65, 65, 64, 64, 62, 62, 60].map((midi, i, a) => ({ midi, units: i === a.length - 1 ? 8 : 1 }))
export const STEPS: TruthNote[] = [60, 62, 64, 65, 67, 65, 64, 62, 64, 65, 67, 69, 71, 72].map((midi, i, a) => ({ midi, units: i === a.length - 1 ? 8 : 2 }))
// 8th-length pairs: a dotted 8th, then a 16th a step/half step away, then a rest (a phrase-end figure)
const TAIL16: TruthNote[] = [[67, 3], [65, 5, 4], [64, 3], [62, 5, 4], [60, 3], [62, 5, 4], [65, 3], [64, 5, 4], [69, 3], [68, 5, 4], [67, 3], [66, 5, 4]]
  .map(([midi, units, rest]) => ({ midi, units, rest }))
const WIND = [1, 0.15, 0.6, 0.1, 0.35, 0.06, 0.2, 0.04]     // clarinet-like: odd harmonics strong
const BOWED = [1, 0.8, 0.6, 0.5, 0.4, 0.3, 0.25, 0.2, 0.15, 0.1]
const PLUCK = [1, 0.5, 0.35, 0.2, 0.12, 0.08, 0.05]

export const TAKES: Take[] = [
  { ...PITCH, name: 'clean' },
  { ...PITCH, name: 'vib30', vib: 30 },
  { ...PITCH, name: 'vib70', vib: 70 },
  { ...PITCH, name: 'flat40_vib30', vib: 30, cents: () => -40 },
  { ...PITCH, name: 'sharp55_vib30', vib: 30, cents: () => 55 },
  { ...PITCH, name: 'scoop100_vib30', vib: 30, scoop: -100, scoopDur: 0.1 },
  { ...PITCH, name: 'scoop200_vib50', vib: 50, scoop: -200, scoopDur: 0.12 },
  { ...PITCH, name: 'drift0to-80_vib30', vib: 30, cents: (t, T) => -80 * t / T },
  { ...PITCH, name: 'jitter_vib40', vib: 40, jitter: 4 },
  { ...PITCH, name: 'breathy_vib40', vib: 40, noise: 0.12 },
  { ...PITCH, name: 'weakF0_vib30', vib: 30, harm: [0.25, 1, 0.6, 0.3, 0.2, 0.1] },
  { ...PITCH, name: 'male_low_vib40', vib: 40, notes: quarters(MELODY.map(m => m - 12)) },
  { ...PITCH, name: 'legato_glide_vib40', vib: 40, legato: true, glideMs: 90 },
  // ── rhythm ──
  {
    name: 'rhythm_mixed_vib30', bpm: 100, vib: 30, sound: 0.9, timingSd: 0.025,
    notes: [4, 2, 2, 6, 2, 4, 4, 3, 1, 2, 2, 8, 4, 2, 2, 4, 4, 8].map((units, i) => ({ midi: [60, 62, 64, 65, 67, 69, 67, 65, 64, 62, 60, 62, 64, 64, 65, 67, 65, 64][i], units })),
  },
  {
    name: 'rhythm_repeated_vib30', bpm: 100, vib: 30, breath: 0.03,
    notes: [64, 64, 64, 64, 67, 67, 65, 65, 64, 64, 64, 64].map(midi => ({ midi, units: 4 })),
  },
  {
    name: 'rhythm_long_rest', bpm: 100, vib: 20, sound: 0.9,
    notes: [
      ...quarters([60, 62, 64, 65]),
      { midi: 67, units: 40, rest: 36 },          // a quarter, then 2¼ bars of rest
      ...quarters([65, 64, 62, 60]),
    ],
  },
  {
    name: 'rhythm_pickup16', bpm: 90, vib: 20, sound: 0.9, startUnits: 15,
    notes: [{ midi: 62, units: 1 }, ...quarters([67, 67, 69, 71]), { midi: 72, units: 8 }],
  },
  {
    name: 'rhythm_pickup8_beat4', bpm: 100, vib: 20, sound: 0.9, startUnits: 14,
    notes: [{ midi: 64, units: 2 }, ...quarters([65, 67, 69, 67]), { midi: 65, units: 8 }],
  },
  {
    name: 'rhythm_detached', bpm: 100, vib: 20, sound: 0.58,
    notes: quarters([60, 62, 64, 65, 67, 65, 64, 62]),
  },
  {
    name: 'rhythm_breath_halves', bpm: 100, vib: 20, breath: 0.35,
    notes: [60, 64, 67, 72, 67, 64, 60, 60].map(midi => ({ midi, units: 8 })),
  },
  {
    name: 'rhythm_latency120', bpm: 100, vib: 30, sound: 0.9, timingSd: 0.02, latency: 0.12,
    notes: [4, 2, 2, 6, 2, 4, 4, 2, 2, 8].map((units, i) => ({ midi: [60, 62, 64, 65, 67, 69, 67, 65, 64, 62][i], units })),
  },
  // ── real-voice habits that split one sung note in two ──
  { ...PITCH, name: 'attack_flat70_120ms', vib: 40, attack: { cents: -70, hold: 0.12 } },
  { ...PITCH, name: 'attack_flat100_100ms', vib: 40, attack: { cents: -100, hold: 0.1 } },
  { ...PITCH, name: 'attack_legato_flat100', vib: 40, legato: true, attack: { cents: -100, hold: 0.12 } },
  { ...PITCH, name: 'attack_overshoot80', vib: 40, legato: true, attack: { cents: 80, hold: 0.1, overshoot: true } },
  { ...PITCH, name: 'attack_settle200', vib: 40, attack: { cents: -200, tau: 0.09 } },
  { ...PITCH, name: 'tremolo12_vib60', vib: 60, am: 12 },
  { name: 'tremolo9_halves', bpm: 80, vib: 50, vibHz: 4.5, am: 9, sound: 0.92, notes: MELODY.slice(0, 8).map(midi => ({ midi, units: 8 })) },
  { name: 'wobble60_halves', bpm: 80, wobble: [60, 2.5], sound: 0.92, notes: MELODY.slice(0, 8).map(midi => ({ midi, units: 8 })) },
  { ...PITCH, name: 'breathy_mid_60ms', vib: 40, breathy: { dur: 0.06 } },
  { ...PITCH, name: 'breathy_mid_110ms', vib: 40, breathy: { dur: 0.11 } },
  { name: 'breathy_mid_halves_140ms', bpm: 80, vib: 40, sound: 0.92, breathy: { dur: 0.14, at: 0.4 }, notes: MELODY.slice(0, 8).map(midi => ({ midi, units: 8 })) },
  // ── key: one borderline note ──
  {
    name: 'key_F_bflat_sharp60', bpm: 100, vib: 30, sound: 0.92, keyFifths: -1,
    notes: [65, 67, 69, 70, 72, 70, 69, 67, 65].map((midi, i) => ({ midi, units: i === 8 ? 8 : 4, ...(midi === 70 ? { detune: i === 3 ? 60 : 55 } : {}) })),
  },
  {
    name: 'key_F_bnatural_intune', bpm: 100, vib: 30, sound: 0.92, keyFifths: -1,
    notes: [65, 67, 69, 71, 72, 71, 69, 67, 65].map((midi, i) => ({ midi, units: i === 8 ? 8 : 4 })),
  },
  // guards: REAL short semitone neighbours must survive the fixes above. (An ON-beat semitone 16th
  // sliding into its neighbour — a Scotch snap — is deliberately absent: it is indistinguishable
  // from an off-pitch start and is read as one.)
  {
    name: 'guard_neighbor16ths', bpm: 100, vib: 20, sound: 0.92,
    notes: [[64, 3], [65, 1], [64, 4], [69, 3], [70, 1], [69, 4], [62, 2], [63, 1], [64, 1], [65, 4], [64, 4], [65, 3], [63, 1], [64, 8]].map(([midi, units]) => ({ midi, units })),
  },
  {
    name: 'guard_neighbor16ths_legato120', bpm: 120, vib: 20, legato: true,
    notes: [[64, 3], [65, 1], [64, 4], [69, 3], [70, 1], [69, 4], [62, 2], [63, 1], [64, 1], [65, 4], [64, 4], [65, 3], [63, 1], [62, 8]].map(([midi, units]) => ({ midi, units })),
  },
  // guards for the release fixes: a REAL short last note (16th, a step or half step off) before a rest
  { name: 'guard_tail16ths', bpm: 100, vib: 20, sound: 0.92, notes: TAIL16 },
  { name: 'guard_tail16ths_legato120', bpm: 120, vib: 20, sound: 0.95, notes: TAIL16 },
  // ── articulation across source families (synthetic; soundfont takes live in instruments.ts) ──
  { name: 'wind_tongue25_repeats', family: 'wind', bpm: 100, harm: WIND, jitter: 1, artic: { gapMs: 25, burst: 0.3, burstMs: 10 }, sound: 1, notes: REPEATS },
  { name: 'wind_tongue15_16ths', family: 'wind', bpm: 100, harm: WIND, jitter: 1, artic: { gapMs: 15, burst: 0.3, burstMs: 8 }, sound: 1, notes: SIXTEENTHS },
  { name: 'wind_softtongue_legato', family: 'wind', bpm: 100, harm: WIND, jitter: 1, legato: true, glideMs: 25, artic: { dipDb: 6, dipMs: 40, burst: 0.08, burstMs: 15 }, notes: REPEATS },
  { name: 'wind_slur_steps', family: 'wind', bpm: 100, harm: WIND, jitter: 1, legato: true, glideMs: 40, notes: STEPS },
  { name: 'bowed_detache', family: 'bowed', bpm: 100, harm: BOWED, vib: 25, vibHz: 6, legato: true, glideMs: 20, artic: { dipDb: 3, dipMs: 30, burst: 0.5, burstMs: 25 }, notes: REPEATS },
  { name: 'bowed_detache_16ths', family: 'bowed', bpm: 90, harm: BOWED, vib: 20, vibHz: 6, legato: true, glideMs: 15, artic: { dipDb: 2, dipMs: 20, burst: 0.4, burstMs: 20 }, notes: SIXTEENTHS },
  { name: 'bowed_legato_vib', family: 'bowed', bpm: 90, harm: BOWED, vib: 30, vibHz: 6, legato: true, glideMs: 50, notes: STEPS },
  { name: 'pluck_repeats', family: 'plucked', bpm: 100, harm: PLUCK, pluck: { decayDbPerSec: 20 }, sound: 1, notes: REPEATS },
  { name: 'pluck_16ths', family: 'plucked', bpm: 100, harm: PLUCK, pluck: { decayDbPerSec: 12 }, sound: 1, notes: SIXTEENTHS },
  { name: 'pluck_ring_halves', family: 'plucked', bpm: 90, harm: PLUCK, pluck: { decayDbPerSec: 8 }, sound: 1, notes: [60, 60, 64, 64, 67, 67, 72, 72].map(midi => ({ midi, units: 8 })) },
  // ── note edges: the end of a note read as another note ──
  { ...PITCH, name: 'release_fall150_vib30', vib: 30, sound: 0.8, release: { cents: -150, dur: 0.12 } },
  { ...PITCH, name: 'release_fall250_vib30', vib: 30, sound: 0.8, release: { cents: -250, dur: 0.15 } },
  { ...PITCH, name: 'release_flip100_vib30', vib: 30, sound: 0.8, release: { cents: 100, dur: 0.1 } },
  { name: 'release_fall200_halves', bpm: 80, vib: 40, sound: 0.85, release: { cents: -200, dur: 0.15 }, notes: MELODY.slice(0, 8).map(midi => ({ midi, units: 8 })) },
  { name: 'wind_sag60', family: 'wind', bpm: 100, harm: WIND, jitter: 1, sound: 0.85, sag: { cents: -60, dur: 0.2 }, notes: quarters(MELODY) },
  { name: 'wind_sag120_halves', family: 'wind', bpm: 80, harm: WIND, jitter: 1, sound: 0.85, sag: { cents: -120, dur: 0.25 }, notes: MELODY.slice(0, 8).map(midi => ({ midi, units: 8 })) },
  // ── metronome bleed (the click heard through speakers into the mic) ──
  { ...PITCH, name: 'click_bleed_vib30', bpm: 100, vib: 30, click: 0.08, startUnits: 4 },
  { name: 'click_bleed_halves', bpm: 90, vib: 30, sound: 0.95, click: 0.1, startUnits: 4, notes: [48, 50, 52, 53, 55, 53, 52, 50].map(midi => ({ midi, units: 8 })) },
]

// ── the same takes through a different input: level (mic gain) and background noise (SNR) ──
const variant = (base: string, prefix: string, extra: Partial<Take>): Take => ({ ...TAKES.find(t => t.name === base)!, ...extra, name: `${prefix}_${base}` })
for (const base of ['breathy_mid_110ms', 'rhythm_repeated_vib30', 'attack_overshoot80', 'rhythm_mixed_vib30', 'tremolo12_vib60']) {
  TAKES.push(variant(base, 'quiet30dB', { gain: 0.03 }))
  TAKES.push(variant(base, 'snr20', { room: 0.025 }))
  TAKES.push(variant(base, 'snr14', { room: 0.05 }))
  if (base !== 'rhythm_mixed_vib30') TAKES.push(variant(base, 'snr8', { room: 0.1 }))
}

export interface Synth {
  pcm: Float32Array
  /** Recording time (s) of the downbeat the click marked, as the app would compute it (no
   *  knowledge of `latency`). */
  beatZeroSec: number
  truth: TruthSpan[]
}

function attackCents(a: NonNullable<Take['attack']>, tn: number, dir: number): number {
  const c = a.overshoot && dir !== 0 ? Math.abs(a.cents) * dir : a.cents
  if (a.tau) return c * Math.exp(-tn / a.tau)
  const hold = a.hold ?? 0.1, fix = a.fix ?? 0.03
  return tn < hold ? c : tn < hold + fix ? c * (1 - (tn - hold) / fix) : 0
}

function rng(seed: number) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 } }

const LEAD = 0.6   // s of silence before beat zero

export function synth(take: Take): Synth {
  const r = rng(42)
  const gauss = () => { const u = r() || 1e-9, v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) }
  const harm = take.harm ?? [1, 0.7, 0.5, 0.35, 0.25, 0.18, 0.12, 0.08]
  const u = 15 / take.bpm
  const beatZeroSec = LEAD
  let pos = take.startUnits ?? 0
  const spans = take.notes.map(n => {
    const ideal = beatZeroSec + pos * u + (take.latency ?? 0)
    const start = ideal + (take.timingSd ? gauss() * take.timingSd : 0)
    const valueSec = (n.units - (n.rest ?? 0)) * u
    pos += n.units
    return { midi: n.midi, start, valueSec, rested: !!n.rest, detune: n.detune ?? 0 }
  })
  const ends = spans.map((s, i) => {
    const next = spans[i + 1]?.start ?? s.start + s.valueSec
    if (take.artic?.gapMs && spans[i + 1] && !s.rested) return next - take.artic.gapMs / 1000
    if (take.legato) return next
    if (s.rested) return s.start + s.valueSec * (take.sound ?? 0.9)
    if (take.breath !== undefined) return next - take.breath
    return s.start + (next - s.start) * (take.sound ?? 0.9)
  })
  const total = (ends.at(-1) ?? LEAD) + 0.5
  const N = Math.ceil(total * SR)
  const pcm = new Float32Array(N)
  let phase = 0, walk = 0, i = 0
  const vibHz = take.vibHz ?? 5.5
  for (let n = 0; n < N; n++) {
    const t = n / SR
    while (i + 1 < spans.length && t >= spans[i + 1].start) i++
    const s = spans[i]
    const room = take.room ?? 0.002
    if (t < s.start || t >= ends[i]) { pcm[n] = (take.gain ?? 1) * room * gauss(); continue }
    const tn = t - s.start
    let midi = s.midi
    if (take.legato && take.glideMs && i > 0 && tn < take.glideMs / 1000) {
      const x = tn / (take.glideMs / 1000)
      midi = spans[i - 1].midi + (s.midi - spans[i - 1].midi) * (0.5 - 0.5 * Math.cos(Math.PI * x))
    }
    let cents = (take.cents?.(t, total) ?? 0) + s.detune
    if (take.vib) cents += take.vib * Math.sin(2 * Math.PI * vibHz * t) * Math.min(1, tn / 0.15)
    if (take.scoop && tn < (take.scoopDur ?? 0.1)) cents += take.scoop * (1 - tn / (take.scoopDur ?? 0.1)) ** 2
    if (take.jitter) { walk += gauss() * take.jitter * 0.01; walk *= 0.9995; cents += walk }
    if (take.attack) cents += attackCents(take.attack, tn, i > 0 ? Math.sign(s.midi - spans[i - 1].midi) : 0)
    if (take.wobble) cents += take.wobble[0] * Math.sin(2 * Math.PI * take.wobble[1] * t + 2.1 * i)
    const len = ends[i] - s.start
    const tail = take.release ?? take.sag
    const x = tail ? Math.max(0, (tn - (len - tail.dur)) / tail.dur) : 0
    if (x > 0) cents += take.release ? take.release.cents * x * x : tail!.cents * x
    const f = 440 * 2 ** ((midi + cents / 100 - 69) / 12)
    phase += 2 * Math.PI * f / SR
    // Legato still articulates a REPEATED pitch ("la-la"): a short ~12 dB dip around the attack.
    const dip = (x: number) => 0.25 + 0.75 * Math.min(1, Math.max(0, x))
    let env = take.legato && !take.artic
      ? Math.min(i > 0 && spans[i - 1].midi === s.midi ? dip(tn / 0.06) : 1, spans[i + 1]?.midi === s.midi ? dip((len - tn) / 0.04) : 1)
      : take.legato ? 1
      : Math.min(1, tn / 0.02, Math.max(0, (len - tn) / 0.04))
    if (take.pluck) env = Math.min(1, tn / 0.003, Math.max(0, (len - tn) / 0.04)) * 10 ** (-take.pluck.decayDbPerSec * tn / 20)
    if (take.artic?.dipDb) {
      const d = 10 ** (-take.artic.dipDb / 20), w = (take.artic.dipMs ?? 40) / 1000
      if (i > 0) env *= d + (1 - d) * Math.min(1, tn / w)
      if (spans[i + 1]) env *= d + (1 - d) * Math.min(1, Math.max(0, (len - tn) / (0.5 * w)))
    }
    if (x > 0) env *= 1 - 0.85 * x
    if (take.am) env *= 10 ** ((take.am / 2) * Math.sin(2 * Math.PI * vibHz * t) / 20)
    let v = 0
    for (let h = 0; h < harm.length; h++) if (f * (h + 1) < SR / 2) v += harm[h] * Math.sin((h + 1) * phase)
    let noise = take.noise ? take.noise * gauss() * (0.5 + (tn < 0.08 ? 1.5 : 0)) : 0
    if (take.breathy && len >= 0.3) {
      const c = len * (take.breathy.at ?? 0.5)
      if (Math.abs(tn - c) < take.breathy.dur / 2) { v *= 0.08; noise += 0.9 * gauss() }
    }
    let burst = 0
    if (take.pluck && tn < 0.006) burst += 0.6 * gauss()
    if (take.artic?.burst && i > 0 && tn < (take.artic.burstMs ?? 10) / 1000) burst += take.artic.burst * gauss()
    pcm[n] = (take.gain ?? 1) * (0.25 * env * v + 0.25 * env * noise + 0.25 * burst + room * gauss())
  }
  if (take.click) addClicks(pcm, take, beatZeroSec)
  const truth = spans.map((s, i) => {
    const articulated = i === 0 || !take.legato || !!take.artic || spans[i - 1].midi === s.midi
    // a slurred note begins where its glide is halfway (the pitch crosses over)
    const start = !articulated && take.glideMs ? s.start + take.glideMs / 2000 : s.start
    return { midi: s.midi, start, end: ends[i], articulated }
  })
  return { pcm, beatZeroSec, truth }
}

/** The metronome of lib/audio/metronome.ts as heard back through the mic: triangle, 1 ms attack,
 *  ~50 ms decay, A5 on downbeats (velocity 1) and E5 otherwise (0.6), from the count-in on. */
function addClicks(pcm: Float32Array, take: Take, beatZeroSec: number) {
  const beat = 60 / take.bpm, beats = take.timeSig?.beats ?? 4
  const n0 = Math.ceil(-beatZeroSec / beat)
  for (let k = n0; beatZeroSec + k * beat < pcm.length / SR; k++) {
    const down = ((k % beats) + beats) % beats === 0
    const f = 440 * 2 ** (((down ? 81 : 76) - 69) / 12)
    const a = take.click! * (down ? 1 : 0.6) * (take.gain ?? 1)
    const s0 = Math.round((beatZeroSec + k * beat) * SR)
    for (let j = 0; j < 0.08 * SR && s0 + j < pcm.length; j++) {
      const t = j / SR
      const ph = (f * t) % 1
      const tri = 4 * Math.abs(ph - 0.5) - 1
      pcm[s0 + j] += a * tri * Math.min(1, t / 0.001) * Math.exp(-t / 0.015)
    }
  }
}
