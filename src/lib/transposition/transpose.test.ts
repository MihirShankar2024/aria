import { describe, it, expect } from 'vitest'
import type { Measure, Note, NoteName, Pitch, Score } from '../../types/score'
import {
  writtenTransposition, concertPitchToWritten, writtenPitchToConcert,
  transposeMeasuresForDisplay, transposeKeySigForDisplay,
} from './transpose'
import { keySigOffsets, explicitOffset } from '../accidentals'
import { getInstrument } from '../instruments'
import { scoreToMusicXML } from '../musicxml/serializer'

const LETTERS: NoteName[] = ['C', 'D', 'E', 'F', 'G', 'A', 'B']
const BASE: Record<NoteName, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
const ACC_FOR_OFFSET: Record<number, Pitch['accidental']> = { 2: 'double_sharp', 1: 'sharp', 0: 'natural', '-1': 'flat', '-2': 'double_flat' }

// Major-key tonic for each fifths value (C♭ … C♯).
const TONIC: Record<number, NoteName> = { [-7]: 'C', [-6]: 'G', [-5]: 'D', [-4]: 'A', [-3]: 'E', [-2]: 'B', [-1]: 'F', 0: 'C', 1: 'G', 2: 'D', 3: 'A', 4: 'E', 5: 'B', 6: 'F', 7: 'C' }

const INSTRUMENTS = ['trumpet_bb', 'alto_saxophone', 'french_horn'] as const
const ALL_KEYS = [-7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7]

let n = 0
const pid = () => `p${n++}`

/** Sounding midi of a pitch under `fifths` (null accidental → key signature). */
function midiIn(p: Pitch, fifths: number): number {
  const offset = p.accidental === null ? (keySigOffsets(fifths)[p.step] ?? 0) : explicitOffset(p.accidental)
  return (p.octave + 1) * 12 + BASE[p.step] + offset
}

/** One octave of the major scale in `fifths`, starting on its tonic in octave 4. */
function majorScale(fifths: number, spelled: 'keyImplied' | 'explicit'): Pitch[] {
  const start = LETTERS.indexOf(TONIC[fifths])
  const offsets = keySigOffsets(fifths)
  return Array.from({ length: 8 }, (_, i) => {
    const abs = 4 * 7 + start + i
    const step = LETTERS[abs % 7]
    const accidental = spelled === 'keyImplied' ? null : ACC_FOR_OFFSET[offsets[step] ?? 0]
    return { id: pid(), step, octave: Math.floor(abs / 7), accidental }
  })
}

const letterIndex = (p: Pitch) => p.octave * 7 + LETTERS.indexOf(p.step)

describe('writtenTransposition — written key stays readable', () => {
  it.each(INSTRUMENTS)('%s: every concert key maps into -7..7 with a matching note interval', instrument => {
    const semitones = getInstrument(instrument).transposition
    for (const concert of ALL_KEYS) {
      const { fifths, intervalFifths } = writtenTransposition(concert, semitones)
      expect(Math.abs(fifths)).toBeLessThanOrEqual(7)
      expect(fifths - concert).toBe(intervalFifths)
      // Same sounding interval (mod octave) as the instrument's transposition.
      expect(((intervalFifths * 7) % 12 + 12) % 12).toBe(((semitones % 12) + 12) % 12)
    }
  })

  it('wraps to the simpler enharmonic key', () => {
    expect(writtenTransposition(6, 2).fifths).toBe(-4)   // F♯ → A♭ (not G♯, 8♯)
    expect(writtenTransposition(5, 2).fifths).toBe(-5)   // B → D♭ (not C♯, 7♯)
    expect(writtenTransposition(4, 2).fifths).toBe(6)    // E → F♯ (6♯ ties 6♭; keep plain interval)
    expect(writtenTransposition(-6, 2).fifths).toBe(-4)  // G♭ → A♭, no wrap needed
    expect(writtenTransposition(4, 9).fifths).toBe(-5)   // E → C♯ (7♯) → D♭
    expect(writtenTransposition(7, 0).fifths).toBe(7)    // no transposition: untouched
    expect(writtenTransposition(7, 12).fifths).toBe(7)   // octave transposition: untouched
  })
})

describe('written notes agree with the written key signature', () => {
  const cases = INSTRUMENTS.flatMap(instrument => [4, 5, 6, 7, -6, -7].map(concert => [instrument, concert] as const))

  it.each(cases)('%s in concert fifths %i: key-implied scale needs no accidentals', (instrument, concert) => {
    const semitones = getInstrument(instrument).transposition
    const writtenFifths = writtenTransposition(concert, semitones).fifths
    expect(transposeKeySigForDisplay({ fifths: concert, mode: 'major' }, instrument).fifths).toBe(writtenFifths)

    const scale = majorScale(concert, 'keyImplied')
    const written = scale.map(p => concertPitchToWritten(p, instrument, concert))
    // Letters consecutive (a scale, not a respelled jumble) and no accidental glyphs.
    written.forEach((p, i) => {
      expect(p.accidental).toBeNull()
      if (i > 0) expect(letterIndex(p) - letterIndex(written[i - 1])).toBe(1)
      // Sounds right: written pitch under the written key, minus the transposition.
      expect(midiIn(p, writtenFifths) - semitones).toBe(midiIn(scale[i], concert))
    })
  })

  it.each(cases)('%s in concert fifths %i: explicitly-spelled scale matches the written key', (instrument, concert) => {
    const semitones = getInstrument(instrument).transposition
    const writtenFifths = writtenTransposition(concert, semitones).fifths
    const keyOffsets = keySigOffsets(writtenFifths)
    const scale = majorScale(concert, 'explicit')
    const written = scale.map(p => concertPitchToWritten(p, instrument, concert))
    written.forEach((p, i) => {
      // Every accidental is exactly what the written key signature already says.
      expect(explicitOffset(p.accidental)).toBe(keyOffsets[p.step] ?? 0)
      expect(midiIn(p, writtenFifths) - semitones).toBe(midiIn(scale[i], concert))
    })
  })

  it('spells concert F♯ major on B♭ trumpet in A♭ major', () => {
    const fSharp: Pitch = { id: 'x', step: 'F', octave: 4, accidental: 'sharp' }
    expect(concertPitchToWritten(fSharp, 'trumpet_bb', 6)).toEqual({ id: 'x', step: 'A', octave: 4, accidental: 'flat' })
    // A chromatic note stays a single accidental and still sounds right: concert A♮ (♭3 of F♯) → C♭.
    const aNat: Pitch = { id: 'y', step: 'A', octave: 4, accidental: 'natural' }
    expect(concertPitchToWritten(aNat, 'trumpet_bb', 6)).toEqual({ id: 'y', step: 'C', octave: 5, accidental: 'flat' })
  })

  it('keeps the plain interval when the key does not wrap', () => {
    const fSharp: Pitch = { id: 'x', step: 'F', octave: 4, accidental: 'sharp' }
    expect(concertPitchToWritten(fSharp, 'trumpet_bb', 2)).toEqual({ id: 'x', step: 'G', octave: 4, accidental: 'sharp' })
  })
})

describe('written → concert round trip', () => {
  const spellings: Pitch[] = LETTERS.flatMap(step =>
    ([null, 'natural', 'sharp', 'flat'] as const).map(accidental => ({ id: pid(), step, octave: 4, accidental })))

  it.each(INSTRUMENTS)('%s: entering the written pitch stores the original concert pitch, in every key', instrument => {
    const semitones = getInstrument(instrument).transposition
    for (const concert of ALL_KEYS) {
      const writtenFifths = writtenTransposition(concert, semitones).fifths
      for (const p of spellings) {
        const written = concertPitchToWritten(p, instrument, concert)
        expect(midiIn(written, writtenFifths) - semitones).toBe(midiIn(p, concert))
        const back = writtenPitchToConcert(written, instrument, concert)
        expect(midiIn(back, concert)).toBe(midiIn(p, concert))
        // A flat moved by a wrapped (diminished) interval can exceed a double flat and is
        // respelled on a neighbouring letter; everything else returns exactly.
        if (p.accidental !== 'flat') expect(back).toEqual(p)
      }
    }
  })

  it('respells instead of writing a triple flat (and never silently drops the alteration)', () => {
    // Concert C♭4 in F♯ major on B♭ trumpet: a d3 up would be E♭♭♭; it sounds D♭4.
    const cFlat: Pitch = { id: 'z', step: 'C', octave: 4, accidental: 'flat' }
    expect(concertPitchToWritten(cFlat, 'trumpet_bb', 6)).toEqual({ id: 'z', step: 'D', octave: 4, accidental: 'flat' })
  })

  it('a click on written A♭ in a concert F♯-major bar stores concert F♯', () => {
    const clicked: Pitch = { id: 'c', step: 'A', octave: 4, accidental: null }   // rides the 4♭ written key
    expect(writtenPitchToConcert(clicked, 'trumpet_bb', 6)).toEqual({ id: 'c', step: 'F', octave: 4, accidental: null })
    expect(writtenPitchToConcert({ ...clicked, accidental: 'flat' }, 'trumpet_bb', 6))
      .toEqual({ id: 'c', step: 'F', octave: 4, accidental: 'sharp' })
  })

  it('an accidental added to written F on B♭ trumpet re-spells the concert note, not the written one', () => {
    // Concert E♭ major → written F major: key-implied concert E♭4 reads as written F4.
    const stored: Pitch = { id: 'e', step: 'E', octave: 4, accidental: null }
    const written = concertPitchToWritten(stored, 'trumpet_bb', -3)
    expect(written).toEqual({ id: 'e', step: 'F', octave: 4, accidental: null })
    // Written F → F♯ sounds concert E♮ (copying ♯ onto the stored E would make E♯).
    expect(writtenPitchToConcert({ ...written, accidental: 'sharp' }, 'trumpet_bb', -3))
      .toEqual({ id: 'e', step: 'E', octave: 4, accidental: 'natural' })
  })
})

describe('transposeMeasuresForDisplay', () => {
  const note = (p: Pitch): Note => ({ id: pid(), type: 'note', pitches: [p], duration: 'quarter', dots: 0, tied: false, voice: 1 })

  it('follows mid-score key changes when choosing each bar’s spelling', () => {
    const measures: Measure[] = [
      { id: 'm1', number: 1, notes: [note({ id: 'a', step: 'F', octave: 4, accidental: null })] },
      { id: 'm2', number: 2, keySig: { fifths: 6, mode: 'major' }, notes: [note({ id: 'b', step: 'F', octave: 4, accidental: null })] },
    ]
    const out = transposeMeasuresForDisplay(measures, 'trumpet_bb', { fifths: 0, mode: 'major' })
    // C major → D major: F → G.
    expect((out[0].notes[0] as Note).pitches[0]).toMatchObject({ step: 'G', accidental: null })
    // F♯ major → A♭ major (wrapped): key-implied F♯ → key-implied A♭.
    expect(out[1].keySig).toEqual({ fifths: -4, mode: 'major' })
    expect((out[1].notes[0] as Note).pitches[0]).toMatchObject({ step: 'A', accidental: null })
  })
})

describe('MusicXML export uses the same spelling', () => {
  it('writes concert F♯ major for B♭ trumpet as A♭ major with A♭ notes', () => {
    const part = {
      id: 'p1', name: 'Tpt', instrument: 'trumpet_bb', clef: 'treble' as const, ties: [], annotations: [],
      measures: [{ id: 'm1', number: 1, notes: [{ id: 'e1', type: 'note' as const, pitches: [{ id: 'h1', step: 'F' as const, octave: 4, accidental: null }], duration: 'whole' as const, dots: 0 as const, tied: false, voice: 1 as const }] }],
    }
    const score: Score = { id: 's', title: 'T', tempo: 60, globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 6, mode: 'major' }, parts: [part], tempoChanges: [] }
    const xml = scoreToMusicXML(score)
    expect(xml).toContain('<key><fifths>-4</fifths>')
    expect(xml).toContain('<pitch><step>A</step><alter>-1</alter><octave>4</octave></pitch>')
  })
})
