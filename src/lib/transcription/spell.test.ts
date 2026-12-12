import { describe, it, expect } from 'vitest'
import { BarAccidentals, spellMidi, spellingToMidi } from './spell'
import { keySigOffsets } from '../accidentals'
import type { KeySig } from '../../types/score'

const C = { fifths: 0, mode: 'major' as const }
const F = { fifths: -1, mode: 'major' as const }
const D = { fifths: 2, mode: 'major' as const }
const Am = { fifths: 0, mode: 'minor' as const }
const Eb = { fifths: -3, mode: 'major' as const }

const name = (midi: number, key: KeySig = C) => {
  const s = spellMidi(midi, key)
  return `${s.step}${s.alter === 1 ? '#' : s.alter === -1 ? 'b' : ''}${s.octave}`
}

describe('spellMidi', () => {
  it('C major chromatic degrees: ♯1 ♭3 ♯4 ♯5 ♭7', () => {
    expect([60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71].map(m => name(m))).toEqual(
      ['C4', 'C#4', 'D4', 'Eb4', 'E4', 'F4', 'F#4', 'G4', 'G#4', 'A4', 'Bb4', 'B4'])
  })
  it('F major: B♭ diatonic, ♯4 is B natural, ♭3 is A♭', () => {
    expect(name(70, F)).toBe('Bb4')
    expect(name(71, F)).toBe('B4')
    expect(name(68, F)).toBe('Ab4')
  })
  it('D major uses F♯/C♯', () => {
    expect(name(66, D)).toBe('F#4')
    expect(name(73, D)).toBe('C#5')
  })
  it('A minor: G♯ leading tone, F♯ raised 6th, B♭ ♭2', () => {
    expect(name(68, Am)).toBe('G#4')
    expect(name(66, Am)).toBe('F#4')
    expect(name(70, Am)).toBe('Bb4')
  })
  it('E♭ major: diatonic flats', () => {
    expect([63, 65, 67, 68, 70, 72, 74].map(m => name(m, Eb))).toEqual(['Eb4', 'F4', 'G4', 'Ab4', 'Bb4', 'C5', 'D5'])
  })
  it('round-trips to the same MIDI number for every key', () => {
    for (let f = -7; f <= 7; f++) for (const mode of ['major', 'minor'] as const) {
      for (let m = 36; m < 96; m++) expect(spellingToMidi(spellMidi(m, { fifths: f, mode }))).toBe(m)
    }
  })
})

describe('BarAccidentals', () => {
  it('writes accidentals only when the pitch in force differs, and carries within the bar', () => {
    const bar = new BarAccidentals(keySigOffsets(-1)) // F major: B♭
    expect(bar.write({ step: 'B', octave: 4, alter: -1 })).toBe(null)       // key already flat
    expect(bar.write({ step: 'B', octave: 4, alter: 0 })).toBe('natural')
    expect(bar.write({ step: 'B', octave: 4, alter: 0 })).toBe(null)        // carried
    expect(bar.write({ step: 'B', octave: 4, alter: -1 })).toBe('flat')     // cancel the natural
    expect(bar.write({ step: 'B', octave: 3, alter: 0 })).toBe('natural')   // other octave: own memory
  })
})
