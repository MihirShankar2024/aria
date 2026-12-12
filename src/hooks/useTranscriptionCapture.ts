import { useCallback, useEffect, useRef, useState } from 'react'
import * as Tone from 'tone'
import type { PitchEvent } from '../types/audio'
import type { TimeSig } from '../types/score'
import { startClick, type ClickHandle } from '../lib/audio/metronome'

export const MAX_SECONDS = 60
const MODEL_RATE = 22050

export type CaptureStatus = 'idle' | 'countIn' | 'recording' | 'processing' | 'done' | 'error'

export interface CaptureResult {
  events: PitchEvent[]
  /** Mono audio at the context rate, for "play recording" in the review. */
  audio: AudioBuffer
  /** Recording-time (s) of beat 1 when a click was used; null → derive from the first onset. */
  beatZeroSec: number | null
}

// Records PCM on the AUDIO thread so each block has an exact context timestamp: the first sample's
// time is what lets a click's beat zero be located inside the recording. Also reports RMS level.
const WORKLET = `
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() { super(); this.first = true; this.on = true; this.port.onmessage = e => { if (e.data === 'stop') this.on = false } }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!this.on) return false
    if (ch) {
      let s = 0; for (let i = 0; i < ch.length; i++) s += ch[i] * ch[i]
      this.port.postMessage({ pcm: ch.slice(0), t: this.first ? currentTime : undefined, rms: Math.sqrt(s / ch.length) })
      this.first = false
    }
    return true
  }
}
registerProcessor('aria-capture', CaptureProcessor)
`
let workletLoaded: Promise<void> | null = null

async function toModelRate(buffer: AudioBuffer): Promise<Float32Array> {
  const length = Math.ceil(buffer.duration * MODEL_RATE)
  const offline = new OfflineAudioContext(1, length, MODEL_RATE)
  const src = offline.createBufferSource()
  src.buffer = buffer
  src.connect(offline.destination)   // multi-channel input is mixed down to mono by the graph
  src.start()
  return (await offline.startRendering()).getChannelData(0)
}

/**
 * Mic / file capture → Basic Pitch detections. Owns the click track, the PCM recorder, the 60 s
 * cap and the worker; the transcription itself (clean → quantize → notate) is pure and lives in
 * lib/transcription so the popup can re-run it (grid change, start nudge) without re-detecting.
 */
export function useTranscriptionCapture() {
  const [status, setStatus] = useState<CaptureStatus>('idle')
  const [error, setError] = useState<string | null>(null)
  const [level, setLevel] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  const [countInBeat, setCountInBeat] = useState(0)
  const [progress, setProgress] = useState(0)
  const [result, setResult] = useState<CaptureResult | null>(null)

  const workerRef = useRef<Worker | null>(null)
  const stopRef = useRef<(() => void) | null>(null)

  const fail = useCallback((msg: string) => { setError(msg); setStatus('error') }, [])

  const detect = useCallback((audio: AudioBuffer, beatZeroSec: number | null) => {
    setStatus('processing')
    setProgress(0)
    void toModelRate(audio).then(pcm => {
      workerRef.current ??= new Worker(new URL('../workers/basicPitch.worker.ts', import.meta.url), { type: 'module' })
      const w = workerRef.current
      w.onmessage = (e: MessageEvent<{ type: string; progress?: number; events?: PitchEvent[]; message?: string }>) => {
        if (e.data.type === 'progress') setProgress(e.data.progress ?? 0)
        else if (e.data.type === 'result') { setResult({ events: e.data.events ?? [], audio, beatZeroSec }); setStatus('done') }
        else fail(e.data.message ?? 'Transcription failed')
      }
      w.onerror = () => fail('Transcription failed to load')
      w.postMessage(pcm, [pcm.buffer])
    }, () => fail('Could not prepare the audio'))
  }, [fail])

  const record = useCallback(async (opts: { tempo: number; timeSig: TimeSig; click: boolean }) => {
    setError(null); setResult(null); setElapsed(0); setLevel(0)
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        // Browser voice processing smears pitch and onsets; we want the raw signal.
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      })
    } catch {
      fail('Microphone access was denied'); return
    }

    await Tone.start()
    const ctx = Tone.getContext()
    workletLoaded ??= ctx.addAudioWorkletModule(URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' })))
    await workletLoaded
    const source = ctx.createMediaStreamSource(stream)
    const node = ctx.createAudioWorkletNode('aria-capture')
    source.connect(node)

    const chunks: Float32Array[] = []
    let firstSampleTime: number | null = null
    let click: ClickHandle | null = null
    let finished = false
    let timer = 0

    const finish = () => {
      if (finished) return
      finished = true
      window.clearInterval(timer)
      click?.stop()
      node.port.postMessage('stop')
      source.disconnect(); node.disconnect()
      stream.getTracks().forEach(t => t.stop())
      stopRef.current = null
      const length = chunks.reduce((s, c) => s + c.length, 0)
      if (length === 0 || firstSampleTime === null) { fail('Nothing was recorded'); return }
      const audio = ctx.createBuffer(1, length, ctx.sampleRate)
      const data = audio.getChannelData(0)
      let o = 0
      for (const c of chunks) { data.set(c, o); o += c.length }
      // What the singer hears is late by the output latency; align beat zero to the ear.
      const raw = ctx.rawContext as unknown as { outputLatency?: number; baseLatency?: number }
      const latency = (raw.outputLatency ?? 0) + (raw.baseLatency ?? 0)
      const beatZeroSec = opts.click && click ? click.beatZeroCtxTime + latency - firstSampleTime : null
      detect(audio, beatZeroSec)
    }
    stopRef.current = finish

    node.port.onmessage = (e: MessageEvent<{ pcm: Float32Array; t?: number; rms: number }>) => {
      if (e.data.t !== undefined) firstSampleTime = e.data.t
      chunks.push(e.data.pcm)
      setLevel(l => Math.max(e.data.rms, l * 0.85))
    }

    click = await startClick({ tempo: opts.tempo, timeSig: opts.timeSig, countInBars: opts.click ? 1 : 0, maxSeconds: MAX_SECONDS, audible: opts.click })
    const recordStart = opts.click ? click.beatZeroCtxTime : ctx.now()
    setStatus(opts.click ? 'countIn' : 'recording')
    timer = window.setInterval(() => {
      const now = ctx.now()
      if (now < recordStart) {
        const beatsLeft = Math.ceil((recordStart - now) / click!.beatSec)
        setCountInBeat(click!.clicksPerBar - beatsLeft + 1)
        return
      }
      setStatus(s => (s === 'countIn' ? 'recording' : s))
      const t = now - recordStart
      setElapsed(t)
      if (t >= MAX_SECONDS) finish()
    }, 50)
  }, [detect, fail])

  const stop = useCallback(() => stopRef.current?.(), [])

  const loadFile = useCallback(async (file: File) => {
    setError(null); setResult(null)
    try {
      await Tone.start()
      const audio = await Tone.getContext().decodeAudioData(await file.arrayBuffer())
      if (audio.duration > MAX_SECONDS + 0.5) { fail(`That file is ${Math.round(audio.duration)} s — trim it to ${MAX_SECONDS} s or less`); return }
      detect(audio, null)
    } catch {
      fail('That file could not be read as audio')
    }
  }, [detect, fail])

  const reset = useCallback(() => {
    stopRef.current = null
    setStatus('idle'); setError(null); setResult(null); setElapsed(0); setLevel(0); setProgress(0)
  }, [])

  useEffect(() => () => { stopRef.current?.(); workerRef.current?.terminate() }, [])

  return { status, error, level, elapsed, countInBeat, progress, result, record, stop, loadFile, reset }
}
