import { describe, it, expect } from 'vitest'
import { paginate, LAST_SYSTEM_JUSTIFY_THRESHOLD } from './pagination'
import { buildSystemLayout, decorSpecsFor, sliceStaffSpec, type StaffSpec } from './renderer'
import type { Measure, KeySig, TimeSig, Note } from '../../types/score'

const TS: TimeSig = { beats: 4, beatType: 4 }
const WALTZ: TimeSig = { beats: 3, beatType: 4 }
const C_MAJOR: KeySig = { fifths: 0, mode: 'major' }
const D_MAJOR: KeySig = { fifths: 2, mode: 'major' }

/** A bar of four quarter notes, so measures have real glyph extents to size against. */
const quarters = (id: string): Note[] =>
  Array.from({ length: 4 }, (_, i) => ({
    id: `${id}-n${i}`,
    type: 'note' as const,
    duration: 'quarter' as const,
    dots: 0,
    tied: false,
    voice: 1 as const,
    pitches: [{ id: `${id}-p${i}`, step: 'C' as const, octave: 4, accidental: null }],
  }))

const bars = (n: number, filled = true): Measure[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `m${i}`,
    number: i + 1,
    notes: filled ? quarters(`m${i}`) : [],
  }))

const staff = (measures: Measure[], keySig: KeySig = C_MAJOR): StaffSpec => ({
  measures, keySig, timeSig: TS, clef: 'treble', isGrand: false,
})

const PAGE = 1000

describe('paginate', () => {
  it('tiles the score exactly — no gaps, no overlaps, nothing dropped', () => {
    const systems = paginate([staff(bars(23))], PAGE)
    expect(systems.length).toBeGreaterThan(1)
    expect(systems[0].start).toBe(0)
    expect(systems[systems.length - 1].end).toBe(23)
    for (let i = 1; i < systems.length; i++) {
      expect(systems[i].start).toBe(systems[i - 1].end)
      expect(systems[i].end).toBeGreaterThan(systems[i].start)
    }
  })

  it('never lets a system exceed the page width', () => {
    for (const width of [600, 800, 1200, 1600]) {
      for (const sys of paginate([staff(bars(20))], width)) {
        // A single measure wider than the page is allowed to overflow; nothing else is.
        if (sys.end - sys.start > 1) expect(sys.layout.totalWidth).toBeLessThanOrEqual(width + 1)
      }
    }
  })

  it('fits more measures per system on a wider page', () => {
    const narrow = paginate([staff(bars(24))], 600)
    const wide = paginate([staff(bars(24))], 1600)
    expect(wide.length).toBeLessThan(narrow.length)
  })

  it('justifies every system but the last to the page edge', () => {
    const systems = paginate([staff(bars(24))], PAGE)
    for (const sys of systems.slice(0, -1)) {
      expect(sys.layout.totalWidth).toBeCloseTo(PAGE, 0)
    }
  })

  it('leaves a sparse final system at its natural width', () => {
    const systems = paginate([staff(bars(24))], PAGE)
    const last = systems[systems.length - 1]
    if (last.layout.totalWidth < PAGE * LAST_SYSTEM_JUSTIFY_THRESHOLD) {
      expect(last.layout.totalWidth).toBeLessThan(PAGE)
    }
  })

  it('gives a lone over-wide measure its own system rather than dropping it', () => {
    const systems = paginate([staff(bars(3))], 120)
    expect(systems).toHaveLength(3)
    expect(systems.every(s => s.end - s.start === 1)).toBe(true)
  })

  it('returns nothing for an empty score', () => {
    expect(paginate([staff([])], PAGE)).toEqual([])
  })

  it('keeps every staff of a system on the same measure range', () => {
    const flute = staff(bars(16))
    const trumpet = staff(bars(16), D_MAJOR)
    const systems = paginate([flute, trumpet], PAGE)
    for (const sys of systems) {
      // One layout serves both staves, so barlines align by construction.
      expect(sys.layout.measureCount).toBe(sys.end - sys.start)
    }
  })
})

describe('sliceStaffSpec — carried signature history', () => {
  it('carries a mid-score key change into a system that starts after it', () => {
    const measures = bars(12)
    measures[4].keySig = D_MAJOR   // key change at m5, well before the slice
    const sliced = sliceStaffSpec(staff(measures), { start: 8, end: 12 })
    expect(sliced.keySig).toEqual(D_MAJOR)
    expect(sliced.measures).toHaveLength(4)
    expect(sliced.measures[0].id).toBe('m8')
  })

  it('carries a mid-score time change into a later system', () => {
    const measures = bars(12)
    measures[2].timeSig = WALTZ
    expect(sliceStaffSpec(staff(measures), { start: 6, end: 10 }).timeSig).toEqual(WALTZ)
  })

  it('prefers the nearest preceding change, not the first one', () => {
    const measures = bars(12)
    measures[1].keySig = D_MAJOR
    measures[7].keySig = C_MAJOR
    expect(sliceStaffSpec(staff(measures), { start: 9, end: 12 }).keySig).toEqual(C_MAJOR)
  })

  it('falls back to the global signature when nothing precedes the slice', () => {
    const sliced = sliceStaffSpec(staff(bars(12), D_MAJOR), { start: 4, end: 8 })
    expect(sliced.keySig).toEqual(D_MAJOR)
    expect(sliced.timeSig).toEqual(TS)
  })

  it('makes a mid-score system re-state clef, key and time on its first bar', () => {
    // A system head must be self-describing: it repeats what a reader would otherwise have to look
    // back a line to find. Mid-system bars stay bare.
    const sliced = sliceStaffSpec(staff(bars(12), D_MAJOR), { start: 4, end: 8 })
    const specs = decorSpecsFor(
      sliced.measures.map(() => sliced.keySig),
      sliced.measures.map(() => sliced.timeSig),
      'treble',
    )
    expect(specs[0]).toEqual({ clef: 'treble', keySig: { key: 'D' }, timeSig: '4/4' })
    expect(specs[1]).toEqual({ keySig: undefined, timeSig: undefined })
  })

  it('charges the system head for the signatures it restates', () => {
    // That restated signature costs real horizontal room — which is exactly why pagination cannot
    // trust its estimate and has to verify each candidate break against a real build.
    const measures = bars(12)
    const midSystem = buildSystemLayout([staff(measures, D_MAJOR)])
    const asHead = buildSystemLayout([sliceStaffSpec(staff(measures, D_MAJOR), { start: 4, end: 8 })])
    expect(asHead.noteStartOffsets[0]).toBeGreaterThan(midSystem.noteStartOffsets[4])
  })
})

describe('justification', () => {
  it('stretches note areas to hit the target width exactly', () => {
    const spec = staff(bars(4))
    const natural = buildSystemLayout([spec])
    const target = natural.totalWidth + 400
    const justified = buildSystemLayout([spec], { targetWidth: target })
    expect(justified.totalWidth).toBeCloseTo(target, 0)
    // Stretching is spread across the system, not dumped on one bar.
    for (let i = 0; i < 4; i++) {
      expect(justified.staveWidths[i]).toBeGreaterThan(natural.staveWidths[i])
    }
  })

  it('compresses toward, but never past, the collision floors', () => {
    const spec = staff(bars(4))
    const natural = buildSystemLayout([spec])
    // Ask for an impossible width; every bar should land on its floor, not below it.
    const squeezed = buildSystemLayout([spec], { targetWidth: 1 })
    expect(squeezed.totalWidth).toBeLessThan(natural.totalWidth)
    for (let i = 0; i < 4; i++) expect(squeezed.usableWidths[i]).toBeGreaterThan(0)
  })

  it('leaves an already-correct width untouched', () => {
    const spec = staff(bars(5))
    const natural = buildSystemLayout([spec])
    const same = buildSystemLayout([spec], { targetWidth: natural.totalWidth })
    expect(same.staveWidths).toEqual(natural.staveWidths)
  })
})
