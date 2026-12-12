import type { Accidental, KeySig, NoteName, Pitch } from '../../types/score'
import { explicitOffset } from '../accidentals'
import type { Spelling } from './types'

const NATURAL_PC: Record<NoteName, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
const LETTERS: NoteName[] = ['C', 'D', 'E', 'F', 'G', 'A', 'B']
const FIFTHS_LETTERS: NoteName[] = ['F', 'C', 'G', 'D', 'A', 'E', 'B']

// Semitones above the tonic → scale-step offset (0 = tonic letter). Chromatic degrees follow
// common practice: major ♯1 ♭3 ♯4 ♯5 ♭7; minor ♭2 ♮3 ♯4 ♮6 ♮7 (raised 6/7 of melodic minor).
const MAJOR_STEPS = [0, 0, 1, 2, 2, 3, 3, 4, 4, 5, 6, 6]
const MINOR_STEPS = [0, 1, 1, 2, 2, 3, 3, 4, 5, 5, 6, 6]

const mod = (n: number, m: number) => ((n % m) + m) % m

function tonic(keySig: KeySig): { letterIndex: number; pc: number } {
  const majorLetter = FIFTHS_LETTERS[mod(keySig.fifths + 1, 7)]
  const majorPc = mod(keySig.fifths * 7, 12)
  const majorIndex = LETTERS.indexOf(majorLetter)
  return keySig.mode === 'minor'
    ? { letterIndex: mod(majorIndex + 5, 7), pc: mod(majorPc + 9, 12) }
    : { letterIndex: majorIndex, pc: majorPc }
}

/** Spell a MIDI number in a key: diatonic notes take the key's letters, chromatic ones the
 *  conventional degree spelling (so F major gets B♮ for ♯4, A♭ for ♭3; never sharps-only). */
export function spellMidi(midi: number, keySig: KeySig): Spelling {
  const t = tonic(keySig)
  const degree = mod(midi - t.pc, 12)
  const steps = (keySig.mode === 'minor' ? MINOR_STEPS : MAJOR_STEPS)[degree]
  const step = LETTERS[mod(t.letterIndex + steps, 7)]
  let alter = mod(midi, 12) - NATURAL_PC[step]
  if (alter > 6) alter -= 12
  if (alter < -6) alter += 12
  const octave = (midi - alter - NATURAL_PC[step]) / 12 - 1
  return { step, octave, alter }
}

export function spellingToMidi(s: Spelling): number {
  return (s.octave + 1) * 12 + NATURAL_PC[s.step] + s.alter
}

export function accidentalForAlter(alter: number): Exclude<Accidental, null> {
  switch (alter) {
    case 2: return 'double_sharp'
    case 1: return 'sharp'
    case -1: return 'flat'
    case -2: return 'double_flat'
    default: return 'natural'
  }
}

/**
 * Per-bar accidental memory for ONE voice, mirroring `resolvePartAccidentals`: a written
 * accidental holds for that letter+octave until the barline; `null` means "whatever is in force"
 * (carried accidental, else the key). Create one per measure per voice.
 */
export class BarAccidentals {
  private memory = new Map<string, number>()
  private keyOffsets: Partial<Record<NoteName, number>>
  constructor(keyOffsets: Partial<Record<NoteName, number>>) { this.keyOffsets = keyOffsets }

  /** Record an already-written pitch (content kept before an insertion point). */
  observe(p: Pitch): void {
    if (p.accidental !== null) this.memory.set(`${p.step}${p.octave}`, explicitOffset(p.accidental))
  }

  /** The `accidental` field to write for a fresh attack of `s`, updating the memory. */
  write(s: Spelling): Accidental {
    const k = `${s.step}${s.octave}`
    const inForce = this.memory.get(k) ?? this.keyOffsets[s.step] ?? 0
    if (inForce === s.alter) return null
    this.memory.set(k, s.alter)
    return accidentalForAlter(s.alter)
  }
}
