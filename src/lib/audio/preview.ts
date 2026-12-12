import * as Tone from 'tone'
import type { Score } from '../../types/score'
import { buildSoundingSchedule } from '../playback/schedule'
import { loadSoundFont } from './soundfonts'
import { performHead } from './performance'

const LOOKAHEAD = 0.25 // s scheduled ahead of the clock
const TICK_MS = 50

/**
 * Self-contained audition for the transcription popup: plays a (temporary) score's notes and/or a
 * recorded AudioBuffer in sync, WITHOUT the global Transport that score playback owns. Notes are
 * scheduled a little ahead in a timer loop rather than all up front, so `stop()` is immediate.
 *
 * `recordingStartSec` is the time inside `recording` that lines up with the score's start; a
 * negative value delays the recording instead.
 */
export async function startPreview(opts: {
  score?: Score
  recording?: AudioBuffer
  recordingStartSec?: number
  onEnd?: () => void
}): Promise<() => void> {
  await Tone.start()
  const ctx = Tone.getContext()
  const t0 = Tone.now() + 0.1
  let stopped = false
  let endSec = 0

  let source: AudioBufferSourceNode | null = null
  if (opts.recording) {
    const offset = opts.recordingStartSec ?? 0
    source = ctx.createBufferSource()
    source.buffer = opts.recording
    Tone.connect(source, Tone.getDestination())
    if (offset >= 0) source.start(t0, Math.min(offset, opts.recording.duration))
    else source.start(t0 - offset, 0)
    endSec = Math.max(endSec, opts.recording.duration - offset)
  }

  let timer = 0
  let sampler: Tone.Sampler | null = null
  if (opts.score) {
    const { heads, totalSec } = buildSoundingSchedule(opts.score)
    endSec = Math.max(endSec, totalSec)
    sampler = await loadSoundFont(opts.score.parts[0].instrument)
    let next = 0
    const pump = () => {
      const horizon = Tone.now() + LOOKAHEAD - t0
      while (next < heads.length && heads[next].startSec <= horizon) {
        const h = heads[next++]
        const { velocity, durationSec } = performHead(h, 1)
        sampler!.triggerAttackRelease(h.noteName, durationSec, t0 + h.startSec, velocity)
      }
    }
    pump()
    timer = window.setInterval(pump, TICK_MS)
  }

  const done = window.setTimeout(() => { if (!stopped) { stop(); opts.onEnd?.() } }, (t0 - Tone.now() + endSec) * 1000 + 150)

  function stop() {
    if (stopped) return
    stopped = true
    window.clearInterval(timer)
    window.clearTimeout(done)
    sampler?.releaseAll()
    try { source?.stop() } catch { /* not started yet */ }
    source?.disconnect()
  }
  return stop
}
