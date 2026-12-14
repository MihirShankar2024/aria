/**
 * The metronome is heard by the mic: through speakers, or leaking from headphones. Each click is a
 * short triangle tone (A5 on downbeats, E5 otherwise) that the pitch model reads as a 40–50 ms note
 * and the articulation cues read as an attack; inside a held note it split the note in two.
 * Knowing exactly when the clicks sounded, their partials are removed from the pitch picture, and a
 * boundary at a click must clear a higher bar (the click's own rise and flux look like an attack).
 */
export const CLICK_DOWNBEAT_MIDI = 81   // A5
export const CLICK_BEAT_MIDI = 76       // E5

export interface ClickSchedule {
  times: number[]   // recording seconds of each click
  midis: number[]   // its pitch
}

/** All clicks from the count-in to the end of the recording. */
export function clickSchedule(o: { beatZeroSec: number; beatSec: number; clicksPerBar: number; durationSec: number }): ClickSchedule {
  const times: number[] = [], midis: number[] = []
  for (let k = Math.ceil(-o.beatZeroSec / o.beatSec); o.beatZeroSec + k * o.beatSec < o.durationSec; k++) {
    times.push(o.beatZeroSec + k * o.beatSec)
    midis.push(((k % o.clicksPerBar) + o.clicksPerBar) % o.clicksPerBar === 0 ? CLICK_DOWNBEAT_MIDI : CLICK_BEAT_MIDI)
  }
  return { times, midis }
}

/** A click sounds from slightly before its scheduled time (latency estimate error) to ~90 ms after. */
const PRE = 0.025, POST = 0.09
// triangle wave: odd harmonics (×3 = +19.02 st, ×5 = +27.86 st); the model also echoes the octave
const PARTIALS = [0, 12, 19.02, 24, 27.86]

export function nearClick(clicks: ClickSchedule | undefined, sec: number): number {
  if (!clicks) return -1
  for (let i = 0; i < clicks.times.length; i++) if (sec >= clicks.times[i] - PRE && sec <= clicks.times[i] + POST) return i
  return -1
}

/** The click partials sounding at `sec` (MIDI), or null: the pitch picker reads those bins as empty,
 *  so a voice under the click keeps its own peak. */
export function clickPartials(clicks: ClickSchedule, sec: number): number[] | null {
  const i = nearClick(clicks, sec)
  return i < 0 ? null : PARTIALS.map(d => clicks.midis[i] + d)
}
