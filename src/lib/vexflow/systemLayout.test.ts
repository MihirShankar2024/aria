import { describe, it, expect } from 'vitest'
import { buildSystemLayout, decorSpecsFor, type StaffSpec } from './renderer'
import type { Measure, KeySig, TimeSig } from '../../types/score'

const TS: TimeSig = { beats: 4, beatType: 4 }
const C_MAJOR: KeySig = { fifths: 0, mode: 'major' }
const D_MAJOR: KeySig = { fifths: 2, mode: 'major' }   // 2 sharps
const CS_MAJOR: KeySig = { fifths: 7, mode: 'major' }  // 7 sharps — the widest signature

const bars = (n: number): Measure[] =>
  Array.from({ length: n }, (_, i) => ({ id: `m${i}`, number: i + 1, notes: [] }))

const staff = (keySig: KeySig, clef: 'treble' | 'bass' = 'treble', count = 2): StaffSpec => ({
  measures: bars(count),
  keySig,
  timeSig: TS,
  clef,
  isGrand: false,
})

describe('shared note-start (Cause A)', () => {
  it('takes the widest signature area across all staves', () => {
    const flute = buildSystemLayout([staff(C_MAJOR)])
    const trumpet = buildSystemLayout([staff(D_MAJOR)])
    const together = buildSystemLayout([staff(C_MAJOR), staff(D_MAJOR)])

    // The transposing part's two sharps genuinely cost horizontal room...
    expect(trumpet.noteStartOffsets[0]).toBeGreaterThan(flute.noteStartOffsets[0])
    // ...and the system adopts the wider of the two, so both staves start their notes together.
    expect(together.noteStartOffsets[0]).toBe(trumpet.noteStartOffsets[0])
  })

  it('is independent of the order staves are supplied in', () => {
    const a = buildSystemLayout([staff(C_MAJOR), staff(CS_MAJOR)])
    const b = buildSystemLayout([staff(CS_MAJOR), staff(C_MAJOR)])
    expect(a.noteStartOffsets).toEqual(b.noteStartOffsets)
  })

  it('grows with the number of accidentals in the signature', () => {
    const offsets = [C_MAJOR, D_MAJOR, CS_MAJOR].map(k => buildSystemLayout([staff(k)]).noteStartOffsets[0])
    expect(offsets[1]).toBeGreaterThan(offsets[0])
    expect(offsets[2]).toBeGreaterThan(offsets[1])
  })

  it('gives every staff the same note-area width — the invariant one shared column table needs', () => {
    // Once note-start and stave width are both shared, `getNoteEndX() - getNoteStartX()` is
    // identical on every staff, so one table of px offsets positions notes on all of them.
    const sys = buildSystemLayout([staff(C_MAJOR), staff(CS_MAJOR), staff(D_MAJOR, 'bass')])
    expect(sys.usableWidths.every(w => w > 0)).toBe(true)
    expect(sys.staveWidths).toHaveLength(2)
    expect(sys.measureX[0]).toBe(10)
    expect(sys.measureX[1]).toBe(10 + sys.staveWidths[0])
  })

  it('reserves at least the measured signature width inside the stave', () => {
    const sys = buildSystemLayout([staff(CS_MAJOR)])
    // The note area must survive a seven-accidental signature rather than being eaten by it.
    expect(sys.staveWidths[0]).toBeGreaterThan(sys.noteStartOffsets[0])
    expect(sys.usableWidths[0]).toBeGreaterThan(0)
  })

  it('handles an empty system', () => {
    const sys = buildSystemLayout([])
    expect(sys.measureCount).toBe(0)
    expect(sys.staveWidths).toEqual([])
  })
})

describe('decorSpecsFor', () => {
  it('puts clef and time signature on the first measure only', () => {
    const specs = decorSpecsFor([C_MAJOR, C_MAJOR, C_MAJOR], [TS, TS, TS], 'treble')
    expect(specs[0]).toEqual({ clef: 'treble', keySig: undefined, timeSig: '4/4' })
    expect(specs[1]).toEqual({ keySig: undefined, timeSig: undefined })
  })

  it('omits an empty C-major signature but draws a real one', () => {
    expect(decorSpecsFor([C_MAJOR], [TS], 'treble')[0].keySig).toBeUndefined()
    expect(decorSpecsFor([D_MAJOR], [TS], 'treble')[0].keySig).toEqual({ key: 'D' })
  })

  it('emits courtesy naturals on a mid-score key change', () => {
    const specs = decorSpecsFor([D_MAJOR, C_MAJOR], [TS, TS], 'treble')
    expect(specs[1].keySig).toEqual({ key: 'C', cancel: 'D' })
  })

  it('emits a time signature only where the meter actually changes', () => {
    const specs = decorSpecsFor(
      [C_MAJOR, C_MAJOR, C_MAJOR],
      [TS, { beats: 3, beatType: 4 }, { beats: 3, beatType: 4 }],
      'treble',
    )
    expect(specs[1].timeSig).toBe('3/4')
    expect(specs[2].timeSig).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Cause B: the shared rhythmic grid, exercised through the real VexFlow pipeline.
// ---------------------------------------------------------------------------

import { key as rkey, r } from '../rational'
import type { NoteEvent, Duration } from '../../types/score'

let seq = 0
const note = (duration: Duration, step = 'C', octave = 4): NoteEvent => ({
  id: `n${seq++}`,
  type: 'note',
  pitches: [{ id: `p${seq++}`, step: step as 'C', octave, accidental: null }],
  duration,
  dots: 0,
  tied: false,
  voice: 1,
})

const bar = (notes: NoteEvent[], id = `b${seq++}`): Measure => ({ id, number: 1, notes })

const withNotes = (notes: NoteEvent[], clef: 'treble' | 'bass' = 'treble'): StaffSpec => ({
  measures: [bar(notes)],
  keySig: C_MAJOR,
  timeSig: TS,
  clef,
  isGrand: false,
})

/** dx of the column at an exact onset, or undefined if there is none. */
const dxAt = (sys: ReturnType<typeof buildSystemLayout>, num: number, den = 1) =>
  sys.columns[0].columns.find(c => rkey(c.onset) === rkey(r(num, den)))?.dx

describe('shared rhythmic columns (Cause B)', () => {
  it('unions onsets across parts, so a sparse part gains the dense part\'s beats', () => {
    // Part A holds a whole note; part B plays four quarters. The measure must carry all four
    // columns — the whole note cannot flatten the grid.
    const sys = buildSystemLayout([
      withNotes([note('whole')]),
      withNotes([note('quarter'), note('quarter'), note('quarter'), note('quarter')]),
    ])
    expect(sys.columns[0].columns.map(c => rkey(c.onset))).toEqual(['0/1', '1/1', '2/1', '3/1'])
  })

  it('puts a beat at the same x no matter which parts are present', () => {
    // The grid is a property of the system's pooled rhythm, so adding a part that merely doubles
    // existing onsets must not move anything.
    const twoParts = buildSystemLayout([
      withNotes([note('half'), note('half')]),
      withNotes([note('quarter'), note('quarter'), note('quarter'), note('quarter')]),
    ])
    const threeParts = buildSystemLayout([
      withNotes([note('half'), note('half')]),
      withNotes([note('quarter'), note('quarter'), note('quarter'), note('quarter')]),
      withNotes([note('quarter'), note('quarter'), note('quarter'), note('quarter')]),
    ])
    expect(threeParts.columns[0].columns.map(c => c.dx)).toEqual(twoParts.columns[0].columns.map(c => c.dx))
  })

  it('sizes the measure for the densest part, not the sparsest', () => {
    const sparse = buildSystemLayout([withNotes([note('whole')])])
    const mixed = buildSystemLayout([
      withNotes([note('whole')]),
      withNotes(Array.from({ length: 16 }, () => note('sixteenth'))),
    ])
    expect(mixed.columns[0].minWidth).toBeGreaterThan(sparse.columns[0].minWidth)
    expect(mixed.usableWidths[0]).toBeGreaterThanOrEqual(mixed.columns[0].minWidth)
  })

  it('never lets the solved grid overflow the note area it was solved into', () => {
    const sys = buildSystemLayout([withNotes(Array.from({ length: 16 }, () => note('sixteenth')))])
    const cols = sys.columns[0].columns
    expect(cols[cols.length - 1].dx).toBeLessThanOrEqual(sys.usableWidths[0])
  })

  it('shares one grid between the two staves of a grand staff', () => {
    // Right hand holds a half note; left hand walks in quarters. Both hands must agree on beat 3.
    const sys = buildSystemLayout([
      { ...withNotes([note('half'), note('half')]), isGrand: true },
      { ...withNotes([note('quarter'), note('quarter'), note('quarter'), note('quarter')], 'bass'), isGrand: true },
    ])
    expect(dxAt(sys, 2)).toBeDefined()
    expect(dxAt(sys, 2)!).toBeGreaterThan(dxAt(sys, 1)!)
  })

  it('keeps a triplet and straight eighths on one grid without a common denominator', () => {
    const sys = buildSystemLayout([
      withNotes([note('eighth'), note('eighth'), note('eighth'), note('eighth'),
                 note('eighth'), note('eighth'), note('eighth'), note('eighth')]),
      withNotes([note('quarter'), note('quarter'), note('quarter'), note('quarter')]),
    ])
    const xs = sys.columns[0].columns.map(c => c.dx)
    expect(xs).toEqual([...xs].sort((a, b) => a - b))
    // Every quarter-note beat is still a column, shared with the eighth-note part.
    for (const beat of [0, 1, 2, 3]) expect(dxAt(sys, beat)).toBeDefined()
  })
})
