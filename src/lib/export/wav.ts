/**
 * WAV export — an offline render of the same performance the Play button gives you.
 *
 * The score is played into an `OfflineAudioContext` rather than recorded in real time, so a
 * four-minute piece renders in seconds. Everything that decides how it sounds is shared with live
 * playback: `buildSoundingSchedule` for pitch and timing, `performHead` for velocity and
 * articulation, and the same MusyngKite samples via `SAMPLE_URLS` / `sampleBaseUrl`.
 *
 * Samplers cannot be borrowed from `loadSoundFont`: a Tone node belongs to the context it was made
 * in, and those live on the online one. Instead the raw sample files are fetched once (cached here
 * across exports), then decoded by the offline context so their sample rate matches the render.
 */
import * as Tone from 'tone'
import type { Score } from '../../types/score'
import { buildSoundingSchedule } from '../playback/schedule'
import { performHead } from '../audio/performance'
import { SAMPLE_URLS, sampleBaseUrl } from '../audio/soundfonts'
import { encodeWav, normalizePeak } from './wavEncode'

export { WAV_MIME, WAV_EXT } from './wavEncode'

/** Let the final notes decay instead of clipping them off at the last barline. */
const RELEASE_TAIL_SEC = 3
const SAMPLE_RATE = 44100
const CHANNELS = 2
/** Matches the release used by the live sampler, so the decay sounds the same. */
const SAMPLER_RELEASE = 1

export interface WavRenderOptions {
  partVolumes?: Record<string, number>
  /** Reports coarse progress so a long fetch does not look like a hang. */
  onProgress?: (stage: 'fetching' | 'rendering' | 'encoding', ratio: number) => void
  signal?: AbortSignal
}

/** Downloaded sample files, keyed by absolute URL. Undecoded, so any context can use them. */
const fileCache = new Map<string, ArrayBuffer>()

async function fetchSample(url: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const cached = fileCache.get(url)
  if (cached) return cached
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`Could not load instrument sample: ${url} (${response.status})`)
  const bytes = await response.arrayBuffer()
  fileCache.set(url, bytes)
  return bytes
}

/** Every (instrument, note) sample the score needs, fetched once and shared between parts. */
async function fetchInstrumentSamples(
  instrumentKeys: string[],
  options: WavRenderOptions,
): Promise<Map<string, Map<string, ArrayBuffer>>> {
  const jobs: { instrument: string; note: string; url: string }[] = []
  for (const instrument of instrumentKeys)
    for (const [note, file] of Object.entries(SAMPLE_URLS))
      jobs.push({ instrument, note, url: sampleBaseUrl(instrument) + file })

  const out = new Map<string, Map<string, ArrayBuffer>>()
  let done = 0
  // Sequential rather than parallel: dozens of simultaneous requests to the sample CDN get
  // throttled, and progress is meaningless when everything finishes at once.
  for (const job of jobs) {
    if (options.signal?.aborted) throw new DOMException('Export cancelled', 'AbortError')
    const bytes = await fetchSample(job.url, options.signal)
    if (!out.has(job.instrument)) out.set(job.instrument, new Map())
    out.get(job.instrument)!.set(job.note, bytes)
    options.onProgress?.('fetching', ++done / jobs.length)
  }
  return out
}

/**
 * Render `score` to 16-bit stereo WAV bytes.
 *
 * Returns null when there is nothing to play, so the caller can say so rather than handing the user
 * a silent file.
 */
export async function renderScoreToWav(
  score: Score,
  options: WavRenderOptions = {},
): Promise<Uint8Array | null> {
  const { heads, totalSec } = buildSoundingSchedule(score)
  if (totalSec <= 0 || heads.length === 0) return null

  const instrumentKeys = [...new Set(score.parts.map(p => p.instrument))]
  const samples = await fetchInstrumentSamples(instrumentKeys, options)

  options.onProgress?.('rendering', 0)
  const duration = totalSec + RELEASE_TAIL_SEC

  const rendered = await Tone.Offline(async ({ rawContext, transport }) => {
    // Decode inside the offline context so the sample rate matches the render exactly.
    // decodeAudioData detaches its input, so each call gets its own copy of the bytes.
    const samplerByInstrument = new Map<string, Tone.Sampler>()
    for (const instrument of instrumentKeys) {
      const urls: Record<string, AudioBuffer> = {}
      for (const [note, bytes] of samples.get(instrument)!) {
        urls[note] = await rawContext.decodeAudioData(bytes.slice(0))
      }
      samplerByInstrument.set(instrument, new Tone.Sampler({ urls, release: SAMPLER_RELEASE }).toDestination())
    }

    for (const head of heads) {
      const part = score.parts.find(p => p.id === head.partId)
      const sampler = part && samplerByInstrument.get(part.instrument)
      if (!sampler) continue
      const { velocity, durationSec } = performHead(head, options.partVolumes?.[head.partId] ?? 1)
      transport.schedule(t => sampler.triggerAttackRelease(head.noteName, durationSec, t, velocity), head.startSec)
    }
    transport.start(0)
  }, duration, CHANNELS, SAMPLE_RATE)

  options.onProgress?.('encoding', 0)
  const audio = rendered.get()
  if (!audio) throw new Error('Offline render produced no audio')
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i))
  // The raw render peaks around -20 dBFS. Normalizing scales the whole file by one factor, so the
  // balance between parts and dynamics is untouched while the file plays at a sensible level.
  const wav = encodeWav(normalizePeak(channels), audio.sampleRate)
  options.onProgress?.('encoding', 1)
  return wav
}
