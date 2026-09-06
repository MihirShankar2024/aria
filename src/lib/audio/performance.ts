/**
 * How a notated event is actually PERFORMED: its velocity and its sounding length.
 *
 * Extracted so live playback and offline WAV rendering cannot drift apart. `buildSoundingSchedule`
 * already gives every consumer the same pitches and timing; this adds the interpretation layer on
 * top — dynamics, accents, and the articulations that shorten or lengthen a note. If a WAV did not
 * share it, an exported file would quietly stop matching what the Play button produces.
 */
import type { ScheduledHead } from '../playback/schedule'

/** Accented notes are pushed above their dynamic; the result is still clamped to 1. */
const ACCENT_BOOST = 1.25
/** Staccato and spiccato clip the note; a fermata holds it. */
const STACCATO_SCALE = 0.5
const FERMATA_SCALE = 1.8

export interface HeadPerformance {
  velocity: number      // 0–1
  durationSec: number   // sounding length after articulation shaping
}

export function performHead(head: ScheduledHead, partVolume = 1): HeadPerformance {
  const volume = Math.max(0, Math.min(1, partVolume))
  const accented = head.articulations.includes('accent') || head.articulations.includes('marcato')
  const velocity = Math.max(0, Math.min(1, volume * head.dynamic * (accented ? ACCENT_BOOST : 1)))

  let scale = 1
  if (head.articulations.includes('staccato') || head.articulations.includes('spiccato')) scale = STACCATO_SCALE
  if (head.articulations.includes('fermata')) scale = FERMATA_SCALE

  return { velocity, durationSec: head.durSec * scale }
}
