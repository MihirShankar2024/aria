import { describe, it, expect } from 'vitest'
import { beatAtX, xAtBeat, surfaceFromLayout, deriveBeatAnchors, manualLinePiece, manualX } from './beatAnchor'
import { r } from '../rational'
import type { MeasureColumns } from '../vexflow/columns'
import type { SystemLayout } from '../vexflow/renderer'
import type { Annotation, LineAnnotation, Measure } from '../../types/score'

// A 4/4 measure with quarter-note columns at 10, 60, 110, 160 px from the note start.
const cols = (dxs: number[], capacity = 4): MeasureColumns => ({
  columns: dxs.map((dx, i) => ({ onset: r(i), dx })),
  capacity: r(capacity),
  minWidth: 0,
  leftPad: dxs[0] ?? 0,
})
const C = cols([10, 60, 110, 160])
const HEAD = 6

describe('beatAtX / xAtBeat', () => {
  it('is exact at a column: a mark over a notehead centre is that beat, offset 0', () => {
    expect(beatAtX(C, 200, HEAD, 60 + HEAD)).toEqual({ beat: 1, off: 0 })
    expect(xAtBeat(C, 200, HEAD, { beat: 2, off: 0 })).toBe(110 + HEAD)
  })

  it('interpolates between columns', () => {
    expect(beatAtX(C, 200, HEAD, 85 + HEAD).beat).toBeCloseTo(1.5)
    expect(xAtBeat(C, 200, HEAD, { beat: 1.5, off: 0 })).toBeCloseTo(85 + HEAD)
  })

  it('keeps a px remainder outside the notes (over the clef, past the last note)', () => {
    expect(beatAtX(C, 200, HEAD, -30)).toEqual({ beat: 0, off: -30 - (10 + HEAD) })
    const past = beatAtX(C, 200, HEAD, 230)
    expect(past.beat).toBe(4)
    expect(past.off).toBeCloseTo(30)
  })

  it('round-trips any x on the same layout', () => {
    for (const x of [-40, 0, 16, 40, 66, 99, 166, 190, 250]) {
      expect(xAtBeat(C, 200, HEAD, beatAtX(C, 200, HEAD, x))).toBeCloseTo(x)
    }
  })

  it('lands on the same beat in a differently spaced layout', () => {
    // Page mode: same notes, wider bar and a different spread.
    const wide = cols([20, 140, 230, 330])
    const at = beatAtX(C, 200, HEAD, 160 + HEAD)            // over beat 4 in scroll mode
    expect(xAtBeat(wide, 400, HEAD, at)).toBe(330 + HEAD)    // over beat 4 in page mode
    // ...even with a different notehead offset (print glyph size).
    expect(xAtBeat(wide, 400, 9, at)).toBe(330 + 9)
  })

  it('handles an empty measure (no columns) linearly over the note area', () => {
    const empty = cols([])
    expect(xAtBeat(empty, 200, HEAD, beatAtX(empty, 200, HEAD, 100))).toBeCloseTo(100)
  })
})

// ── surfaces ────────────────────────────────────────────────────────────────
const measures: Measure[] = Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, number: i + 1, notes: [] }))
const layout = (widths: number[], dxs: number[][]): SystemLayout => ({
  measureCount: widths.length,
  staveWidths: widths,
  noteStartOffsets: widths.map(() => 20),
  usableWidths: widths.map(w => w - 40),
  measureX: [],
  columns: dxs.map(d => cols(d)),
  totalWidth: widths.reduce((a, b) => a + b, 0) + 20,
  notePad: 20,
})
const scroll = layout([240, 240, 240, 240], [[10, 60, 110, 160], [10, 60, 110, 160], [10, 60, 110, 160], [10, 60, 110, 160]])

describe('surfaces', () => {
  it('derives a legacy mark so it resolves to exactly its stored px on the scroll layout', () => {
    const s = surfaceFromLayout(measures, 0, scroll, 10, HEAD)
    const mark: Annotation = { id: 'a', kind: 'glyph', glyph: 'x', symbolId: 'dyn.f', anchor: { measureId: 'm1', dx: 97, dy: 0 } }
    const [derived] = deriveBeatAnchors([mark], s)
    expect(derived.anchor.at).toBeDefined()
    expect(manualX(derived, s)).toBeCloseTo(s.leftX(1) + 97)
  })

  it('leaves marks that need nothing untouched (identity-stable)', () => {
    const s = surfaceFromLayout(measures, 0, scroll, 10, HEAD)
    const anns: Annotation[] = [{ id: 'a', kind: 'glyph', glyph: 'x', symbolId: 'dyn.f', anchor: { measureId: 'm1', dx: 0, dy: 0, at: { beat: 1, off: 0 } } }]
    expect(deriveBeatAnchors(anns, s)).toBe(anns)
  })

  it('splits a line across two surfaces (systems), opening the hairpin by its share', () => {
    const line: LineAnnotation = {
      id: 'h', kind: 'line', lineType: 'cresc',
      anchor: { measureId: 'm0', dx: 0, dy: 100, at: { beat: 2, off: 0 } }, endDX: 0, endDY: 100,
      endAt: { measures: 3, beat: 2, off: 0 },
    }
    const sys1 = surfaceFromLayout(measures, 0, layout([300, 300], [[10, 80, 150, 220], [10, 80, 150, 220]]), 10, HEAD)
    const sys2 = surfaceFromLayout(measures, 2, layout([300, 300], [[10, 80, 150, 220], [10, 80, 150, 220]]), 10, HEAD)
    const a = manualLinePiece(line, sys1, 0)!
    const b = manualLinePiece(line, sys2, 0)!
    expect(a.hasStart && !a.hasEnd).toBe(true)
    expect(!b.hasStart && b.hasEnd).toBe(true)
    expect(a.x2).toBe(sys1.endX)                 // cut at the end of system 1
    expect(b.x1).toBe(sys2.startX)               // resumes at the start of system 2
    expect(a.segment!.t1).toBeCloseTo(b.segment!.t0)
    expect(a.segment!.continuesAfter && b.segment!.continuesBefore).toBe(true)
  })

  it('draws nothing on a surface the line does not reach', () => {
    const line: LineAnnotation = {
      id: 'h', kind: 'line', lineType: 'cresc',
      anchor: { measureId: 'm0', dx: 0, dy: 100, at: { beat: 0, off: 0 } }, endDX: 0, endDY: 100,
      endAt: { measures: 1, beat: 0, off: 0 },
    }
    const sys2 = surfaceFromLayout(measures, 2, layout([300, 300], [[10, 80, 150, 220], [10, 80, 150, 220]]), 10, HEAD)
    expect(manualLinePiece(line, sys2, 0)).toBeNull()
  })
})
