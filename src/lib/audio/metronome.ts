import * as Tone from 'tone'
import type { TimeSig } from '../../types/score'
import { measureCapacity } from '../beats'
import { isCompound } from '../rests'
import { CLICK_BEAT_MIDI, CLICK_DOWNBEAT_MIDI } from '../transcription/clicks'

export interface ClickHandle {
  /** Audio-context time (s) of beat 1 of the first bar AFTER the count-in. */
  beatZeroCtxTime: number
  /** Seconds per clicked beat (a dotted quarter in compound meter). */
  beatSec: number
  clicksPerBar: number
  stop(): void
}

/**
 * A metronome on its own synth, scheduled straight onto the audio clock (Tone.now()) — it never
 * touches the global Transport, so it can't disturb score playback. Clicks once per notated beat
 * (dotted quarter in 6/8, 9/8, 12/8), accenting each downbeat; `countInBars` bars play before
 * beat zero. With `audible: false` nothing sounds but the timing is still returned, so the
 * no-click path shares one code path.
 */
export async function startClick(opts: {
  tempo: number
  timeSig: TimeSig
  countInBars?: number
  maxSeconds: number
  audible?: boolean
}): Promise<ClickHandle> {
  await Tone.start()
  const compound = isCompound(opts.timeSig)
  const barSec = (measureCapacity(opts.timeSig) * 60) / opts.tempo
  const clicksPerBar = compound ? opts.timeSig.beats / 3 : opts.timeSig.beats
  const beatSec = barSec / clicksPerBar
  const countIn = opts.countInBars ?? 1

  const start = Tone.now() + 0.15 // small lead so the first click isn't clipped
  const beatZeroCtxTime = start + countIn * barSec

  let synth: Tone.Synth | null = null
  if (opts.audible !== false) {
    synth = new Tone.Synth({
      oscillator: { type: 'triangle' },
      envelope: { attack: 0.001, decay: 0.05, sustain: 0, release: 0.02 },
      volume: -8,
    }).toDestination()
    const total = Math.ceil((countIn * barSec + opts.maxSeconds) / beatSec)
    for (let i = 0; i < total; i++) {
      const downbeat = i % clicksPerBar === 0
      const note = Tone.Frequency(downbeat ? CLICK_DOWNBEAT_MIDI : CLICK_BEAT_MIDI, 'midi').toNote()
      synth.triggerAttackRelease(note, 0.03, start + i * beatSec, downbeat ? 1 : 0.6)
    }
  }

  return {
    beatZeroCtxTime,
    beatSec,
    clicksPerBar,
    stop: () => { synth?.dispose(); synth = null },
  }
}
