import { describe, it, expect } from 'vitest'
import type { PitchEvent } from '../../types/audio'
import { keySigOffsets } from '../accidentals'
import { buildPreviewScore } from './pipeline'
import { fromUnits } from './notate'
import { correctToMelodyKey, estimateMelodyKey, keySigForMelody } from './melodyKey'

const line = (midis: number[], cents: number, rel = cents): PitchEvent[] =>
  midis.map((midiNote, i) => ({ midiNote, cents, relCents: rel, startTime: i * 0.5, endTime: i * 0.5 + 0.45, amplitude: 0.8 }))

describe('estimateMelodyKey', () => {
  it('a line on C that ends on C estimates C major and is not given accidentals', () => {
    const midis = [60, 62, 64, 65, 67, 69, 67, 65, 64, 62, 60]
    expect(estimateMelodyKey(line(midis, 0))).toMatchObject({ tonicPc: 0, mode: 'major', fit: 1 })
    expect(correctToMelodyKey(line(midis, 0)).map(e => e.midiNote)).toEqual(midis)
  })

  it('D E F G A B♭ C A, ending on A, estimates A minor rather than C major', () => {
    const midis = [62, 64, 65, 67, 69, 70, 72, 69]
    const key = estimateMelodyKey(line(midis, 0))
    expect(key).toMatchObject({ tonicPc: 9, mode: 'minor' })
    expect(key!.fit).toBeGreaterThanOrEqual(0.8)
    // B♭ is centered, so it is not pulled even though it sits outside A minor.
    expect(correctToMelodyKey(line(midis, 0)).map(e => e.midiNote)).toEqual(midis)
  })

  it('D E F C♯ D keeps the leading tone because the line is D minor', () => {
    const spec: [number, number][] = [[62, 0], [64, 2], [65, -3], [73, -35], [74, 0]]
    const notes: PitchEvent[] = spec.map(([midiNote, relCents], i) => ({
      midiNote, relCents, cents: relCents, startTime: i * 0.5, endTime: i * 0.5 + 0.45, amplitude: 0.8,
    }))
    expect(estimateMelodyKey(notes)).toMatchObject({ tonicPc: 2, mode: 'minor' })
    expect(correctToMelodyKey(notes).map(e => e.midiNote)).toEqual([62, 64, 65, 73, 74])
  })

  it('a chromatic walk has no winner, so a centered out-of-collection pitch stays', () => {
    const chromatic = [60, 62, 63, 64, 65, 66, 67, 68]
    expect(estimateMelodyKey(line(chromatic, 0))).toBeNull()
    expect(correctToMelodyKey(line(chromatic, 4)).map(e => e.midiNote)).toEqual(chromatic)
  })

  it('an in-tune G A B C D E F♯ G is left on those pitches', () => {
    const midis = [67, 69, 71, 72, 74, 76, 78, 67]
    expect(correctToMelodyKey(line(midis, 0)).map(e => e.midiNote)).toEqual(midis)
  })

  it('a clear G major tune keeps F♯, including one that leans flat', () => {
    // Equal lengths leave G minor within 0.12, because E and F♯ are the raised 6th and 7th.
    // Holding the major third (B) makes G major the clear key; a C signature would pull F♯ down to F.
    const midis = [67, 69, 71, 72, 74, 76, 78, 67] // G A B C D E F♯ G
    const events = line(midis, 0).map((e, i) => ({
      ...e,
      ...(i === 2 ? { endTime: e.startTime + 0.9 } : {}),
      ...(i === 6 ? { cents: -36, relCents: -36 } : {}),
    }))
    expect(estimateMelodyKey(events)).toMatchObject({ tonicPc: 7, mode: 'major', fit: 1 })
    expect(correctToMelodyKey(events).map(e => e.midiNote)).toEqual(midis)
  })
})

describe('keySigForMelody', () => {
  it('writes the signature of the sung key, so F♯ is diatonic in G and a sharp in C', () => {
    const g = keySigForMelody({ tonicPc: 7, mode: 'major', fit: 1 })
    const c = keySigForMelody({ tonicPc: 0, mode: 'major', fit: 1 })
    const a = keySigForMelody({ tonicPc: 9, mode: 'minor', fit: 1 })
    expect(g).toEqual({ fifths: 1, mode: 'major' })
    expect(c).toEqual({ fifths: 0, mode: 'major' })
    expect(a).toEqual({ fifths: 0, mode: 'minor' })
    expect(keySigOffsets(g.fifths).F).toBe(1)
    expect(keySigOffsets(c.fifths).F).toBeUndefined()

    const note = (fifthsKey: typeof g) => {
      const score = buildPreviewScore(
        [{ onset: fromUnits(0), length: fromUnits(4), pitches: [{ midi: 66 }] }],
        { tempo: 120, timeSig: { beats: 4, beatType: 4 }, keySig: fifthsKey, instrument: 'piano', clef: 'treble', seed: 'k' },
      )
      const ev = score.parts[0].measures[0].notes.find(n => n.type === 'note')
      return ev?.type === 'note' ? ev.pitches[0].accidental : 'missing'
    }
    expect(note(c)).toBe('sharp')
    expect(note(g)).toBeNull()
  })
})
