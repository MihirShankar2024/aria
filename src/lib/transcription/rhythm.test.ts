import { describe, it, expect } from 'vitest'
import { splitNoteSpan } from './rhythm'

const T44 = { beats: 4, beatType: 4 }
const T34 = { beats: 3, beatType: 4 }
const T68 = { beats: 6, beatType: 8 }
const T24 = { beats: 2, beatType: 4 }

// Compact shape: 'q.' = dotted quarter, '8' eighth, '16' sixteenth, 'h' half, 'w' whole.
const SHORT = { whole: 'w', half: 'h', quarter: 'q', eighth: '8', sixteenth: '16' } as const
const shape = (s: number, e: number, ts: { beats: number; beatType: number }) =>
  splitNoteSpan(s, e, ts).map(p => SHORT[p.duration] + (p.dots ? '.' : ''))

describe('splitNoteSpan — spec examples (sixteenth units, quarter = 4)', () => {
  it('4/4 beat 1, 1.5 beats → dotted quarter', () => {
    expect(shape(0, 6, T44)).toEqual(['q.'])
  })
  it('4/4 beat 2, 1.5 beats → dotted quarter (half-bar exception)', () => {
    expect(shape(4, 10, T44)).toEqual(['q.'])
  })
  it('4/4 beat 2.5 for 2 beats → eighth + quarter + eighth, not a half', () => {
    expect(shape(6, 14, T44)).toEqual(['8', 'q', '8'])
  })
  it('6/8 eighth 2 to the bar end → two eighths + dotted quarter', () => {
    expect(shape(2, 12, T68)).toEqual(['8', '8', 'q.'])
  })
})

describe('splitNoteSpan — simple meter', () => {
  it('whole bar values', () => {
    expect(shape(0, 16, T44)).toEqual(['w'])
    expect(shape(0, 12, T34)).toEqual(['h.'])
    expect(shape(0, 8, T24)).toEqual(['h'])
  })
  it('4/4 dotted half from beat 1, half on beat 3', () => {
    expect(shape(0, 12, T44)).toEqual(['h.'])
    expect(shape(8, 16, T44)).toEqual(['h'])
  })
  it('4/4 half on beat 2 shows beat 3 → quarter + quarter', () => {
    expect(shape(4, 12, T44)).toEqual(['q', 'q'])
  })
  it('3/4 beat 2: half and dotted quarter are fine (equal-level beat)', () => {
    expect(shape(4, 12, T34)).toEqual(['h'])
    expect(shape(4, 10, T34)).toEqual(['q.'])
  })
  it('off-beat inside a beat: sixteenth on "e" then eighth, not a dotted eighth', () => {
    expect(shape(1, 4, T44)).toEqual(['16', '8'])
  })
  it('syncopation into a long note keeps the half-bar half note', () => {
    expect(shape(2, 16, T44)).toEqual(['8', 'q', 'h'])
  })
  it('"8 q 8" syncopation: off-beat quarter crosses a weak beat, never the 4/4 half-bar', () => {
    expect(shape(2, 6, T44)).toEqual(['q'])
    expect(shape(10, 14, T44)).toEqual(['q'])
    expect(shape(6, 10, T44)).toEqual(['8', '8'])
    expect(shape(2, 6, T24)).toEqual(['q'])
    expect(shape(6, 10, T34)).toEqual(['q'])
  })
  it('dotted eighth on the beat is allowed', () => {
    expect(shape(0, 3, T44)).toEqual(['8.'])
  })
  it('pieces tile the span exactly', () => {
    for (let s = 0; s < 16; s++) for (let e = s + 1; e <= 16; e++) {
      const ps = splitNoteSpan(s, e, T44)
      expect(ps[0].start).toBe(s)
      expect(ps.reduce((a, p) => a + p.units, 0)).toBe(e - s)
    }
  })
})

describe('splitNoteSpan — compound meter', () => {
  it('6/8 full bar → dotted half; one beat → dotted quarter', () => {
    expect(shape(0, 12, T68)).toEqual(['h.'])
    expect(shape(6, 12, T68)).toEqual(['q.'])
  })
  it('6/8 quarter + eighth inside a beat', () => {
    expect(shape(0, 4, T68)).toEqual(['q'])
  })
})
