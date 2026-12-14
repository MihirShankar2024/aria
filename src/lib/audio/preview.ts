import * as Tone from 'tone'
import type { Score } from '../../types/score'
import { buildSoundingSchedule, writtenOnsets } from '../playback/schedule'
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
 *
 * `includeNoteIds` (event ids) plays just that passage, like the main transport does for a
 * selection: from the first selected event to the end of the last, with the recording cut to
 * the same span so the two stay aligned.
 */
export async function startPreview(opts: {
  score?: Score
  recording?: AudioBuffer
  recordingStartSec?: number
  includeNoteIds?: Set<string>
  onEnd?: () => void
}): Promise<() => void> {
  await Tone.start()
  const ctx = Tone.getContext()
  const t0 = Tone.now() + 0.1
  let stopped = false
  let endSec = 0

  const include = opts.score && opts.includeNoteIds?.size ? opts.includeNoteIds : undefined
  const span = include ? writtenOnsets(opts.score!, { includeNoteIds: include }) : []
  const fromSec = span.length ? Math.min(...span.map(o => o.startSec)) : 0
  const spanSec = span.length ? Math.max(...span.map(o => o.endSec)) - fromSec : Infinity

  let source: AudioBufferSourceNode | null = null
  if (opts.recording) {
    const offset = (opts.recordingStartSec ?? 0) + fromSec
    source = ctx.createBufferSource()
    source.buffer = opts.recording
    Tone.connect(source, Tone.getDestination())
    if (offset >= 0) source.start(t0, Math.min(offset, opts.recording.duration))
    else source.start(t0 - offset, 0)
    endSec = Math.max(endSec, Math.min(opts.recording.duration - offset, spanSec))
  }

  let timer = 0
  let sampler: Tone.Sampler | null = null
  if (opts.score) {
    const sched = buildSoundingSchedule(opts.score, { includeNoteIds: include })
    const heads = sched.heads.map(h => ({ ...h, startSec: h.startSec - fromSec }))
    endSec = Math.max(endSec, include ? spanSec : sched.totalSec)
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
