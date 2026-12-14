import type { PitchEvent } from '../../types/audio'
import { frameEnergyDb, monophonicDecoder, prepareFrames, type Posteriors } from './contour'
import { computeCues } from './cues'
import type { ClickSchedule } from './clicks'
import { PROFILES, type SourceProfile, type SourceSetting } from './profiles'
import { guessSource, sourceStats, type SourceStats } from './source'

/**
 * Basic Pitch posteriors + the PCM they came from → raw note detections. What the worker runs and
 * what the eval harness measures. `source` picks the articulation profile; 'auto' decodes once
 * neutrally (voice) and re-decodes only if the take looks like another source.
 */
export function detectNotes(post: Omit<Posteriors, 'energyDb' | 'cues' | 'clicks'>, pcm: Float32Array, clicks?: ClickSchedule,
  source: SourceSetting = 'auto'): PitchEvent[] {
  return detectWithSource(post, pcm, clicks, source).events
}

export interface Detection {
  events: PitchEvent[]
  /** The profile used ('auto' resolved). */
  source: SourceProfile
  stats?: SourceStats
}

export function detectWithSource(post: Omit<Posteriors, 'energyDb' | 'cues' | 'clicks'>, pcm: Float32Array, clicks?: ClickSchedule,
  source: SourceSetting = 'auto'): Detection {
  const energyDb = frameEnergyDb(pcm, post.frames.length)
  const fr = prepareFrames({ ...post, energyDb, clicks })
  const cues = computeCues(pcm, post.frames.length, fr.pitch)
  const decoder = monophonicDecoder({ ...post, energyDb, cues, clicks })
  const decode = (p: SourceProfile) => decoder(PROFILES[p].minBoundaryP)
  if (source !== 'auto') return { events: decode(source), source }
  const first = decode('voice')
  const stats = sourceStats(first, fr.energyDb!, fr.pitch)
  const guess = guessSource(stats)
  return { events: PROFILES[guess].minBoundaryP === PROFILES.voice.minBoundaryP ? first : decode(guess), source: guess, stats }
}
