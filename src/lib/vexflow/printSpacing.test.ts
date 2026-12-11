import { describe, it, expect } from 'vitest'
import { buildSystemLayout, decorSpecsFor, sliceStaffSpec, EDITOR_SPACING, type StaffSpec } from './renderer'
import { PRINT_SPACING } from '../export/engrave/profile'
import type { Measure, NoteEvent, TimeSig } from '../../types/score'

const TS: TimeSig = { beats: 4, beatType: 4 }
const quarterBar = (i: number): Measure => ({
  id: `m${i}`, number: i + 1,
  notes: Array.from({ length: 4 }, (_, k): NoteEvent => ({
    id: `n${i}-${k}`, type: 'note', duration: 'quarter', dots: 0, tied: false, voice: 1,
    pitches: [{ id: `p${i}-${k}`, step: 'G', octave: 4, accidental: null }],
  })),
})
const staff = (n: number, measures?: Measure[]): StaffSpec => ({
  measures: measures ?? Array.from({ length: n }, (_, i) => quarterBar(i)),
  keySig: { fifths: 0, mode: 'major' }, timeSig: TS, clef: 'treble',
})

describe('spacing profiles', () => {
  it('omitting `spacing` is exactly the editor profile', () => {
    expect(buildSystemLayout([staff(4)])).toEqual(buildSystemLayout([staff(4)], { spacing: EDITOR_SPACING }))
  })

  it('print sizes measures by duration: more, shorter notes get more room', () => {
    const bar = (i: number, dur: NoteEvent['duration'], count: number): Measure => ({
      id: `d${i}`, number: i + 1,
      notes: Array.from({ length: count }, (_, k): NoteEvent => ({
        id: `d${i}-${k}`, type: 'note', duration: dur, dots: 0, tied: false, voice: 1,
        pitches: [{ id: `dp${i}-${k}`, step: 'G', octave: 4, accidental: null }],
      })),
    })
    // Bar 0 carries the clef and time signature, so compare bars 1–3 only.
    const spec = staff(0, [bar(0, 'quarter', 4), bar(1, 'whole', 1), bar(2, 'quarter', 4), bar(3, 'eighth', 8)])
    const w = buildSystemLayout([spec], { spacing: PRINT_SPACING }).staveWidths
    expect(w[2]).toBeGreaterThan(w[1])
    expect(w[3]).toBeGreaterThan(w[2])
    expect(buildSystemLayout([spec], { spacing: PRINT_SPACING }).notePad).toBe(PRINT_SPACING.notePad)
  })
})

describe('time signature at continuing systems', () => {
  it('the editor restates it (unchanged behaviour)', () => {
    const s = sliceStaffSpec(staff(8), { start: 4, end: 8 })
    expect(s.carriedTimeSig).toBeUndefined()
    expect(decorSpecsFor([s.keySig], [s.timeSig], 'treble', s.carriedTimeSig)[0].timeSig).toBe('4/4')
  })

  it('print states it only where the meter changes', () => {
    const same = sliceStaffSpec(staff(8), { start: 4, end: 8 }, { restateTimeSig: false })
    expect(decorSpecsFor([same.keySig], [same.timeSig], 'treble', same.carriedTimeSig)[0].timeSig).toBeUndefined()

    const bars = Array.from({ length: 8 }, (_, i) => quarterBar(i))
    bars[4] = { ...bars[4], timeSig: { beats: 3, beatType: 4 } }
    const changed = sliceStaffSpec(staff(8, bars), { start: 4, end: 8 }, { restateTimeSig: false })
    expect(decorSpecsFor([changed.keySig], [changed.timeSig], 'treble', changed.carriedTimeSig)[0].timeSig).toBe('3/4')
  })

  it('the first system always states it', () => {
    const first = sliceStaffSpec(staff(8), { start: 0, end: 4 }, { restateTimeSig: false })
    expect(decorSpecsFor([first.keySig], [first.timeSig], 'treble', first.carriedTimeSig)[0].timeSig).toBe('4/4')
  })
})
