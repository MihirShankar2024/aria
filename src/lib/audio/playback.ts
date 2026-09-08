import * as Tone from 'tone'
import type { Score } from '../../types/score'
import { loadSoundFont } from './soundfonts'
import { buildSoundingSchedule, writtenOnsets } from '../playback/schedule'
import { performHead } from './performance'

// Samplers from the current playthrough, kept so pause/stop can silence any
// notes still ringing (their envelopes live on the audio clock, not the transport).
let activeSamplers: Tone.Sampler[] = []

export async function buildAndPlayScore(score: Score, onStop?: () => void, selectedNoteIds?: Set<string>, partVolumes?: Record<string, number>, offsetSec = 0): Promise<void> {
  // The sounding schedule (resolved pitch + timing + tie-merge) is pure data, shared with the
  // AI's analysis "ears". Playback just triggers it. The selection filter is applied inside,
  // before tie-merge. `totalSec` stops at the last written event, so trailing empty measures
  // are never played through.
  const { heads, totalSec } = buildSoundingSchedule(score, { includeNoteIds: selectedNoteIds })
  // Nothing written anywhere: never start the transport, so the playhead can't run (and
  // auto-scroll) over an empty grid.
  if (totalSec <= 0) { onStop?.(); return }

  // Playing a selection treats it as the whole piece: it ends after the last selected note rather
  // than running silently to the end of the score.
  // Measured over WRITTEN events, so a selection that ends on a rest plays through that rest
  // instead of cutting out at the last attack (and a rest-only selection still has a span).
  const endSec = selectedNoteIds?.size
    ? writtenOnsets(score, { includeNoteIds: selectedNoteIds }).reduce((end, o) => Math.max(end, o.endSec), 0)
    : totalSec
  if (offsetSec >= endSec) { onStop?.(); return }

  await Tone.start()
  const transport = Tone.getTransport()
  transport.cancel()
  transport.stop()
  transport.seconds = offsetSec
  transport.bpm.value = score.tempo

  const parts = await Promise.all(
    score.parts.map(async part => ({
      part,
      sampler: await loadSoundFont(part.instrument),
    })),
  )
  activeSamplers = parts.map(p => p.sampler)
  const samplerByPart = new Map(parts.map(p => [p.part.id, p.sampler]))

  for (const head of heads) {
    const sampler = samplerByPart.get(head.partId)
    if (!sampler) continue
    // Velocity and articulation shaping are shared with the offline WAV renderer, so an exported
    // file sounds like what the Play button produces. Applied per trigger rather than on the
    // sampler, since loadSoundFont caches one sampler per instrument — two parts on the same
    // instrument would otherwise cross-contaminate.
    const { velocity, durationSec } = performHead(head, partVolumes?.[head.partId] ?? 1)
    // Schedule on the transport (not via `+time`) so pause/resume halt and continue in lock-step.
    transport.schedule(t => sampler.triggerAttackRelease(head.noteName, durationSec, t, velocity), head.startSec)
  }

  // Absolute (not `+endSec`) so the end still lands in the right place after starting at an offset
  // or seeking mid-flight.
  transport.scheduleOnce(() => onStop?.(), endSec)
  transport.start()
}

/**
 * Move the playhead of an already-scheduled playthrough. Heads sit at absolute transport times, so
 * jumping in either direction just works; notes whose onset precedes the target are not retriggered,
 * so anything ringing across the jump is released rather than left hanging.
 */
export function seekTo(sec: number): void {
  Tone.getTransport().seconds = Math.max(0, sec)
  for (const s of activeSamplers) s.releaseAll()
}

/** Current transport position in seconds — the playhead while a playthrough is live. */
export function getTransportSec(): number {
  return Tone.getTransport().seconds
}

// Halt playback but keep the playhead position so a later resume continues from
// here. Also releases any sounding notes so nothing rings on past the pause.
export function pausePlayback(): void {
  Tone.getTransport().pause()
  for (const s of activeSamplers) s.releaseAll()
}

// Resume from the paused playhead position.
export function resumePlayback(): void {
  Tone.getTransport().start()
}

// Fully stop and rewind the playhead to the beginning, silencing all notes.
export function stopPlayback(): void {
  const transport = Tone.getTransport()
  transport.stop()
  transport.cancel()
  transport.position = 0
  for (const s of activeSamplers) s.releaseAll()
}
