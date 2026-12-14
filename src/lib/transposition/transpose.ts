import type { Note, NoteName, Pitch, Measure, KeySig } from '../../types/score'
import { midiToPitch } from '../vexflow/renderer'
import { getInstrument } from '../instruments'

const LETTERS: NoteName[] = ['C', 'D', 'E', 'F', 'G', 'A', 'B']

// Chromatic shift by `semitones`, re-spelling via midi (may introduce sharps/flats).
// Used by arrow-key nudge of selected notes (±1 = half step, ±12 = octave).
export function transposeChromatic(pitch: Pitch, semitones: number): Pitch {
  return transposePitch(pitch, semitones)
}

// Diatonic shift by `steps` staff positions (letter + octave), keeping the
// accidental as-is. Used by drag-move so notes snap to staff lines/spaces.
export function diatonicStep(pitch: Pitch, steps: number): Pitch {
  const abs = pitch.octave * 7 + LETTERS.indexOf(pitch.step) + steps
  return { ...pitch, step: LETTERS[((abs % 7) + 7) % 7], octave: Math.floor(abs / 7) }
}

function pitchToMidi(pitch: Pitch): number {
  const base: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
  const accOffset =
    pitch.accidental === 'sharp' ? 1 :
    pitch.accidental === 'flat' ? -1 :
    pitch.accidental === 'double_sharp' ? 2 :
    pitch.accidental === 'double_flat' ? -2 : 0
  return (pitch.octave + 1) * 12 + base[pitch.step] + accOffset
}

function transposePitch(pitch: Pitch, semitones: number): Pitch {
  // Preserve the source notehead id so ties/slurs attached to it follow the transpose.
  return { ...midiToPitch(pitchToMidi(pitch) + semitones), id: pitch.id }
}

const OFFSET_TO_ACC: Record<number, Pitch['accidental']> = {
  2: 'double_sharp', 1: 'sharp', 0: 'natural', '-1': 'flat', '-2': 'double_flat',
}

const mod = (n: number, m: number) => ((n % m) + m) % m

// Transpose by a musical *interval* (so spelling stays diatonic), as opposed to the
// chromatic re-spell above. The interval is `semitones` wide and `intervalFifths` steps
// around the circle of fifths (M2 = +2, d3 = -10: both 2 semitones, different letters).
// Used by concert/written conversion, where the key signature is moved by the same
// `intervalFifths` (see writtenTransposition), so:
//  - a key-implied note (accidental null) keeps null and rides the transposed key sig;
//  - an explicitly-altered note keeps its exact sounding pitch (concert +/- interval).
function transposeInterval(pitch: Pitch, semitones: number, intervalFifths: number): Pitch {
  if (semitones === 0 && intervalFifths === 0) return pitch
  // Nearest letter span to the interval's width whose letter class matches its fifths
  // (each fifth moves 4 letters): M2 → 1 letter, d3 → 2 letters.
  const generic = Math.round((semitones * 7) / 12)
  let adjust = mod(4 * intervalFifths - generic, 7)
  if (adjust > 3) adjust -= 7
  let shifted = diatonicStep(pitch, generic + adjust)
  if (pitch.accidental === null) {
    return { ...shifted, accidental: null, id: pitch.id }
  }
  const target = pitchToMidi(pitch) + semitones
  let offset = target - pitchToMidi({ ...shifted, accidental: null })
  // Beyond a double accidental (e.g. concert C♭ moved by a d3 = E♭♭♭): step to the
  // neighbouring letter so the note keeps its sound.
  while (Math.abs(offset) > 2) {
    shifted = diatonicStep(shifted, Math.sign(offset))
    offset = target - pitchToMidi({ ...shifted, accidental: null })
  }
  return { ...shifted, accidental: OFFSET_TO_ACC[offset], id: pitch.id }
}

/**
 * The written key for a concert key on an instrument sounding `semitones` below its written
 * pitch, plus the interval (in fifths) that notes in that key must move by so their spelling
 * agrees with it. The key moves by the plain interval (M2 = +2 fifths); if that lands beyond
 * six sharps/flats it is respelled enharmonically (8♯ → 4♭, 7♯ → 5♭), and the notes then move
 * by the matching enharmonic interval (d3 instead of M2) so they don't fight the signature.
 * Octave transpositions (no shift around the circle) keep the concert key as-is.
 */
export function writtenTransposition(concertFifths: number, semitones: number): { fifths: number; intervalFifths: number } {
  let shift = mod(semitones * 7, 12)   // 0..11
  if (shift > 6) shift -= 12            // -> [-5, 6]
  let fifths = concertFifths + shift
  if (shift !== 0) {
    while (fifths > 6) fifths -= 12
    while (fifths < -6) fifths += 12
  }
  return { fifths, intervalFifths: fifths - concertFifths }
}

// Transpose a key signature (in fifths) by `semitones`; see writtenTransposition.
export function transposeKeyFifths(fifths: number, semitones: number): number {
  return writtenTransposition(fifths, semitones).fifths
}

// Pitch-level conversions. A click in transposed view yields a written pitch that must
// be stored as concert (writtenPitchToConcert); the reverse spells a stored concert
// pitch for hit-testing against the written display. No-ops for non-transposing parts.
// `concertFifths` is the CONCERT key in effect where the pitch sits (both directions):
// it decides the enharmonic interval, so written spelling matches the written key.
export function writtenPitchToConcert(pitch: Pitch, instrumentKey: string, concertFifths: number): Pitch {
  const semitones = getInstrument(instrumentKey).transposition
  if (semitones === 0) return pitch
  return transposeInterval(pitch, -semitones, -writtenTransposition(concertFifths, semitones).intervalFifths)
}

export function concertPitchToWritten(pitch: Pitch, instrumentKey: string, concertFifths: number): Pitch {
  const semitones = getInstrument(instrumentKey).transposition
  if (semitones === 0) return pitch
  return transposeInterval(pitch, semitones, writtenTransposition(concertFifths, semitones).intervalFifths)
}

// Convert a concert-pitch note to the written pitch for a transposing instrument.
// e.g. concert C4 → written D4 for Bb trumpet (transposition = +2)
export function concertToWritten(note: Note, instrumentKey: string, concertFifths: number): Note {
  if (getInstrument(instrumentKey).transposition === 0) return note
  return { ...note, pitches: note.pitches.map(p => concertPitchToWritten(p, instrumentKey, concertFifths)) }
}

// Convert a written pitch for a transposing instrument back to concert pitch.
export function writtenToConcert(note: Note, instrumentKey: string, concertFifths: number): Note {
  if (getInstrument(instrumentKey).transposition === 0) return note
  return { ...note, pitches: note.pitches.map(p => writtenPitchToConcert(p, instrumentKey, concertFifths)) }
}

// Display helpers: turn a part's concert-pitch measures/key into the written
// (transposed) form for rendering. No-op for non-transposing instruments. All ids
// are preserved so ties/slurs/selection keep matching.
export function transposeKeySigForDisplay(keySig: KeySig, instrumentKey: string): KeySig {
  const instrument = getInstrument(instrumentKey)
  if (instrument.transposition === 0) return keySig
  return { ...keySig, fifths: transposeKeyFifths(keySig.fifths, instrument.transposition) }
}

// `concertKeySig` is the concert key in effect at measures[0] (the global key for a whole
// part, the slice's effective key for a system); mid-run key changes are tracked from there.
export function transposeMeasuresForDisplay(measures: Measure[], instrumentKey: string, concertKeySig: KeySig): Measure[] {
  const instrument = getInstrument(instrumentKey)
  if (instrument.transposition === 0) return measures
  let concertFifths = concertKeySig.fifths
  return measures.map(m => {
    if (m.keySig) concertFifths = m.keySig.fifths
    return {
      ...m,
      keySig: m.keySig ? transposeKeySigForDisplay(m.keySig, instrumentKey) : m.keySig,
      notes: m.notes.map(e => (e.type === 'note' ? concertToWritten(e, instrumentKey, concertFifths) : e)),
    }
  })
}
