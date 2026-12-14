import { describe, it, expect } from 'vitest'
import type { PitchEvent } from '../../types/audio'
import { correctToMelodyKey } from './melodyKey'
import { snapToKey } from './tuning'

const line = (midis: number[], cents: number): PitchEvent[] =>
  midis.map((midiNote, i) => ({ midiNote, cents, relCents: cents, startTime: i * 0.5, endTime: i * 0.5 + 0.45, amplitude: 0.8 }))

// C D E F G G F E D C A A
const melody = [60, 62, 64, 65, 67, 67, 65, 64, 62, 60, 69, 57]

describe('correctToMelodyKey', () => {
  it('a singer ~55¢ sharp, decoded a semitone up, is brought back with no score key', () => {
    const decoded = line(melody.map(m => m + 1), -45)
    const out = correctToMelodyKey(decoded)
    expect(out.map(e => e.midiNote)).toEqual(melody)
    expect(out[0].cents).toBe(55)
    expect(out[0].relCents).toBe(55)
  })

  it('a singer ~55¢ flat, decoded a semitone down, is brought back up', () => {
    const out = correctToMelodyKey(line(melody.map(m => m - 1), 45))
    expect(out.map(e => e.midiNote)).toEqual(melody)
    expect(out[0].cents).toBe(-55)
  })

  it('a singer 40¢ flat but decoded on the right pitches stays put', () => {
    // Median |cents| is 40, so the shift search runs. The other semitone is an equally clean
    // scale, and that is not enough until the anchor is within 5¢ of the halfway point.
    expect(correctToMelodyKey(line(melody, -40)).map(e => e.midiNote)).toEqual(melody)
  })

  it('an in-tune chromatic walk is not shifted and not snapped', () => {
    const chromatic = [60, 62, 63, 64, 65, 66, 67, 68] // C D D♯ E F F♯ G G♯
    expect(correctToMelodyKey(line(chromatic, 5)).map(e => e.midiNote)).toEqual(chromatic)
  })

  it('a chromatic line still is not shifted when the cents are ambiguous', () => {
    const chromatic = [60, 62, 63, 64, 65, 66, 67, 68]
    expect(correctToMelodyKey(line(chromatic, -40)).map(e => e.midiNote)).toEqual(chromatic)
  })

  it('a D♭ pentatonic line keeps its pitches', () => {
    const pentatonic = [61, 63, 66, 68, 70, 66, 63, 61]
    expect(correctToMelodyKey(line(pentatonic, 5)).map(e => e.midiNote)).toEqual(pentatonic)
  })

  it('returns pitched events and never a key signature for the score', () => {
    const out = correctToMelodyKey(line(melody, 0))
    expect(Array.isArray(out)).toBe(true)
    expect(out.map(e => e.midiNote)).toEqual(melody)
    expect(out).not.toHaveProperty('fifths')
    expect(out).not.toHaveProperty('mode')
  })
})

describe('snapToKey', () => {
  const F = { fifths: -1, mode: 'major' as const }
  const notes = (spec: [number, number][]): PitchEvent[] =>
    spec.map(([midiNote, relCents], i) => ({ midiNote, relCents, cents: relCents, startTime: i * 0.5, endTime: i * 0.5 + 0.45, amplitude: 0.8 }))

  it('a B♭ sung sharp enough to read B♮ in F major is a B♭ (perfect fifth, not a tritone)', () => {
    const out = snapToKey(notes([[65, 0], [67, 5], [69, -3], [71, -42], [72, 2], [65, 0]]), F)
    expect(out.map(e => e.midiNote)).toEqual([65, 67, 69, 70, 72, 65])
    expect(out[3].relCents).toBe(58)
  })

  it('a chromatic note sung near its centre stays', () => {
    expect(snapToKey(notes([[65, 0], [67, 5], [69, -3], [71, -12], [72, 2]]), F).map(e => e.midiNote)).toEqual([65, 67, 69, 71, 72])
  })

  it('in C major the same borderline note stays B♮', () => {
    const C = { fifths: 0, mode: 'major' as const }
    expect(snapToKey(notes([[65, 0], [67, 5], [69, -3], [71, -42], [72, 2]]), C).map(e => e.midiNote)).toEqual([65, 67, 69, 71, 72])
  })

  it('leaning is measured against the singer\'s own placement, not 0¢', () => {
    // a singer who sits ~30¢ flat throughout: −42 on the B is only 12¢ flatter than usual
    expect(snapToKey(notes([[65, -30], [67, -28], [69, -33], [71, -42], [72, -30]]), F).map(e => e.midiNote)).toEqual([65, 67, 69, 71, 72])
  })

  it('minor keys keep the raised leading tone', () => {
    const Dm = { fifths: -1, mode: 'minor' as const }
    expect(snapToKey(notes([[62, 0], [64, 2], [65, -3], [73, -35], [74, 0]]), Dm).map(e => e.midiNote)).toEqual([62, 64, 65, 73, 74])
  })
})
