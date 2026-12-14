/**
 * Instrument takes rendered from the app's own soundfonts (MusyngKite, gleitz CDN — the samples
 * playback uses), humanised with per-note detune and timing noise. Every note is a fresh sample, so
 * every note is articulated: these measure re-articulation on real instrument attacks. (True slurs
 * can't be rendered from one-shot samples; the synthetic takes cover them.)
 *
 * Samples are fetched once into .cache/sf/ (needs network the first time).
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { MPEGDecoder } from 'mpg123-decoder'
import { SR, type Family, type Take, type TruthNote, type TruthSpan, REPEATS, SIXTEENTHS, STEPS, MELODY } from './takes'

const sfDir = path.join(import.meta.dirname, '.cache/sf')
const CDN = 'https://gleitz.github.io/midi-js-soundfonts/MusyngKite'

export interface SfTake extends Take {
  sf: { instrument: string; detuneSd?: number }
}

const NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B']
const sampleName = (m: number) => `${NAMES[m % 12]}${Math.floor(m / 12) - 1}`

const decoded = new Map<string, Map<string, Float32Array>>()

async function samples(instrument: string): Promise<Map<string, Float32Array>> {
  const hit = decoded.get(instrument)
  if (hit) return hit
  fs.mkdirSync(sfDir, { recursive: true })
  const file = path.join(sfDir, `${instrument}-mp3.js`)
  if (!fs.existsSync(file)) {
    const res = await fetch(`${CDN}/${instrument}-mp3.js`)
    if (!res.ok) throw new Error(`soundfont ${instrument}: HTTP ${res.status}`)
    fs.writeFileSync(file, await res.text())
  }
  const src = fs.readFileSync(file, 'utf8')
  const dec = new MPEGDecoder()
  await dec.ready
  const out = new Map<string, Float32Array>()
  for (const m of src.matchAll(/"([A-G]b?\d)":\s*"data:audio\/mp3;base64,([^"]+)"/g)) {
    const { channelData, sampleRate } = dec.decode(new Uint8Array(Buffer.from(m[2], 'base64')))
    await dec.reset()
    out.set(m[1], trimLead(resample(channelData[0], sampleRate / SR)))
  }
  dec.free()
  decoded.set(instrument, out)
  return out
}

/** Linear-interpolation resample by `ratio` (input samples per output sample). */
function resample(x: Float32Array, ratio: number): Float32Array {
  const n = Math.floor(x.length / ratio)
  const y = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const p = i * ratio, k = Math.floor(p), f = p - k
    y[i] = x[k] * (1 - f) + (x[k + 1] ?? 0) * f
  }
  return y
}

/** mp3 encoder/decoder delay is leading silence; the note starts where the sound does (−50 dB). */
function trimLead(x: Float32Array): Float32Array {
  let peak = 0
  for (const v of x) peak = Math.max(peak, Math.abs(v))
  let i = 0
  while (i < x.length && Math.abs(x[i]) < peak * 0.003) i++
  return x.subarray(Math.max(0, i - 8))
}

function rng(seed: number) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 } }

const LEAD = 0.6
const FADE = 0.05   // s: damper / release at the note's end

export async function renderSf(take: SfTake): Promise<{ pcm: Float32Array; beatZeroSec: number; truth: TruthSpan[] }> {
  const r = rng(7)
  const gauss = () => { const u = r() || 1e-9, v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) }
  const bank = await samples(take.sf.instrument)
  const u = 15 / take.bpm
  let pos = take.startUnits ?? 0
  const spans = take.notes.map(n => {
    const start = LEAD + pos * u + (take.timingSd ? gauss() * take.timingSd : 0)
    pos += n.units
    return { midi: n.midi, start, ioi: n.units * u, rest: (n.rest ?? 0) * u, detune: (take.sf.detuneSd ?? 0) * gauss() }
  })
  // `held` = when the release fade starts; the sounding end (truth) is its −6 dB point
  const held = spans.map((s, i) => {
    const next = spans[i + 1]?.start
    const value = s.ioi - s.rest
    return next !== undefined && !s.rest ? (next - s.start) * (take.sound ?? 0.9) : value * (take.sound ?? 0.9)
  })
  const truth: TruthSpan[] = spans.map((s, i) => ({ midi: s.midi, start: s.start, end: s.start + held[i] + FADE / 2, articulated: true }))
  const total = (truth.at(-1)?.end ?? LEAD) + 0.6
  const pcm = new Float32Array(Math.ceil(total * SR))
  spans.forEach((s, i) => {
    const smp = bank.get(sampleName(s.midi))
    if (!smp) throw new Error(`${take.sf.instrument}: no sample for ${sampleName(s.midi)}`)
    const ratio = 2 ** (s.detune / 1200)
    const len = held[i]
    const s0 = Math.round(s.start * SR)
    const n = Math.round((len + FADE) * SR)
    for (let j = 0; j < n && s0 + j < pcm.length; j++) {
      const p = j * ratio, k = Math.floor(p)
      if (k + 1 >= smp.length) break
      const v = smp[k] + (smp[k + 1] - smp[k]) * (p - k)
      const t = j / SR
      pcm[s0 + j] += v * (t > len ? Math.max(0, 1 - (t - len) / FADE) : 1)
    }
  })
  let peak = 0
  for (const v of pcm) peak = Math.max(peak, Math.abs(v))
  const g = 0.5 / (peak || 1)
  const room = take.room ?? 0.002
  for (let i = 0; i < pcm.length; i++) pcm[i] = pcm[i] * g + room * gauss()
  return { pcm, beatZeroSec: LEAD, truth }
}

const sf = (name: string, family: Family, instrument: string, notes: TruthNote[], o: Partial<SfTake> & { transpose?: number } = {}): SfTake => {
  const { transpose = 0, ...rest } = o
  return {
    name: `sf_${name}`, family, bpm: 100, sound: 0.92, timingSd: 0.012,
    notes: notes.map(n => ({ ...n, midi: n.midi + transpose })),
    ...rest, sf: { instrument, detuneSd: family === 'plucked' ? 4 : 12 },
  }
}

export const SF_TAKES: SfTake[] = [
  sf('piano_repeats', 'plucked', 'acoustic_grand_piano', REPEATS),
  sf('piano_16ths', 'plucked', 'acoustic_grand_piano', SIXTEENTHS, { sound: 0.95 }),
  sf('piano_legato', 'plucked', 'acoustic_grand_piano', MELODY.map(midi => ({ midi, units: 4 })), { sound: 1 }),
  sf('guitar_repeats', 'plucked', 'acoustic_guitar_nylon', REPEATS, { transpose: -12, sound: 1 }),
  sf('guitar_16ths', 'plucked', 'acoustic_guitar_nylon', SIXTEENTHS, { transpose: -12, sound: 1 }),
  sf('trumpet_repeats', 'wind', 'trumpet', REPEATS),
  sf('trumpet_legato_tongue', 'wind', 'trumpet', REPEATS, { sound: 1 }),
  sf('trumpet_16ths', 'wind', 'trumpet', SIXTEENTHS, { sound: 1 }),
  sf('sax_repeats', 'wind', 'alto_sax', REPEATS, { sound: 1, transpose: -5 }),
  sf('flute_repeats', 'wind', 'flute', REPEATS, { transpose: 12, sound: 0.95 }),
  sf('horn_steps', 'wind', 'french_horn', STEPS, { transpose: -7, sound: 1 }),
  sf('violin_repeats', 'bowed', 'violin', REPEATS, { transpose: 7, sound: 1 }),
  sf('violin_16ths', 'bowed', 'violin', SIXTEENTHS, { sound: 1 }),
  sf('cello_repeats', 'bowed', 'cello', REPEATS, { transpose: -24, sound: 1 }),
  sf('snr20_trumpet_legato_tongue', 'wind', 'trumpet', REPEATS, { sound: 1, room: 0.012 }),
  sf('snr20_piano_repeats', 'plucked', 'acoustic_grand_piano', REPEATS, { room: 0.012 }),
]
