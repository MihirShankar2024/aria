import './tfjsWorkerShim'
import { BasicPitch } from '@spotify/basic-pitch'
import { detectWithSource } from '../lib/transcription/detect'
import type { ClickSchedule } from '../lib/transcription/clicks'
import type { SourceSetting } from '../lib/transcription/profiles'

/**
 * Audio → raw note detections (Spotify Basic Pitch). Input must be mono Float32 at 22050 Hz.
 * The model runs here; decoding its posteriors into notes is `detectWithSource` (pure, unit-tested,
 * and the same code the transcription eval harness measures). The last take's posteriors are kept so
 * a different source profile re-decodes without re-running the model.
 *
 * Messages in:  Float32Array | { pcm: Float32Array, clicks?, source? } | { redecode: SourceSetting }
 * Messages out: { type: 'progress', progress } | { type: 'result', events, source } | { type: 'error', message }
 */

// Bundled with the app (public/models/basic-pitch) — no CDN dependency at runtime.
const MODEL_URL = new URL(`${import.meta.env.BASE_URL}models/basic-pitch/model.json`, self.location.origin).href
const model = new BasicPitch(MODEL_URL)

type Msg = Float32Array | { pcm: Float32Array; clicks?: ClickSchedule; source?: SourceSetting } | { redecode: SourceSetting }

let last: { post: { frames: number[][]; onsets: number[][]; contours: number[][] }; pcm: Float32Array; clicks?: ClickSchedule } | null = null

const decode = (source: SourceSetting) => {
  const d = detectWithSource(last!.post, last!.pcm, last!.clicks, source)
  self.postMessage({ type: 'result', events: d.events, source: d.source })
}

self.onmessage = async (e: MessageEvent<Msg>) => {
  try {
    if (!(e.data instanceof Float32Array) && 'redecode' in e.data) {
      if (!last) throw new Error('Nothing to re-decode')
      decode(e.data.redecode)
      return
    }
    const { pcm, clicks, source = 'auto' } = e.data instanceof Float32Array ? { pcm: e.data } : e.data
    const frames: number[][] = []
    const onsets: number[][] = []
    const contours: number[][] = []
    await model.evaluateModel(
      pcm,
      (f: number[][], o: number[][], c: number[][]) => { frames.push(...f); onsets.push(...o); contours.push(...c) },
      (progress: number) => self.postMessage({ type: 'progress', progress }),
    )
    last = { post: { frames, onsets, contours }, pcm, clicks }
    decode(source)
  } catch (err) {
    self.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}
