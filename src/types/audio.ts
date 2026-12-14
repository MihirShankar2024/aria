// The cursor is always parked somewhere, so there is no distinct "stopped" state: not playing
// means paused at the cursor.
export type PlaybackStatus = 'playing' | 'paused'

export interface PlaybackState {
  status: PlaybackStatus
  currentBeat: number
  loopStart: number | null
  loopEnd: number | null
  tempo: number
}

export type SoundFontStatus = 'unloaded' | 'loading' | 'ready' | 'error'

export interface InstrumentConfig {
  key: string
  displayName: string
  shortName?: string        // abbreviated name for later systems of a printed score ('Tpt.')
  transposition: number     // semitones up from concert pitch (e.g. Bb trumpet = 2)
  clef: 'treble' | 'bass' | 'alto'
  rangeMin: number          // MIDI note number
  rangeMax: number          // MIDI note number
  comfortableMin: number    // idiomatic low
  comfortableMax: number    // idiomatic high
  soundfontUrl: string      // URL template for samples
  midiProgram: number       // General MIDI program number (0-127), for MIDI/MusicXML export
}

export interface PitchEvent {
  midiNote: number
  startTime: number         // seconds
  endTime: number           // seconds
  amplitude: number         // 0–1 confidence / velocity
  cents?: number            // median deviation of the sung pitch from midiNote, in cents (may exceed ±50 when the singer is off/drifting)
  relCents?: number         // the same deviation measured from the singer's own tuning reference (−50…+50 when decoded normally)
  reattack?: boolean        // the detector saw a fresh attack at startTime: never merge into a same-pitch predecessor
  slurredIn?: boolean       // began inside the previous note's sound (no gap, no level dip): the voice only moved pitch
}
