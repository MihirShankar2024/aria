import { describe, it, expect } from 'vitest'
import { annotationFromDrag, snapBarGlyph, spawnGesture } from './annotationSpawn'
import { findCatalogEntry, type CatalogEntry } from '../../lib/annotations/catalog'
import { surfaceFromLayout, manualX, markBoundsOnSurface } from '../../lib/annotations/beatAnchor'
import { barGlyphY, BAR_GLYPH_SCALE, STAFF_HEIGHT, type BarGlyph } from '../../lib/annotations/barGlyph'
import { buildLineShape, HAIRPIN_MAX_OPENING } from '../../lib/annotations/lineShapes'
import { STAVE_TOP_OFFSET } from '../../lib/vexflow/hitTest'
import { r } from '../../lib/rational'
import type { MeasureColumns } from '../../lib/vexflow/columns'
import type { SystemLayout } from '../../lib/vexflow/renderer'
import type { LineAnnotation, Measure } from '../../types/score'

const entry = (id: string): CatalogEntry => findCatalogEntry(id)!
const cols = (dxs: number[]): MeasureColumns => ({ columns: dxs.map((dx, i) => ({ onset: r(i), dx })), capacity: r(4), minWidth: 0, leftPad: dxs[0] ?? 0 })
const measures: Measure[] = Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, number: i + 1, notes: [] }))
// Four 200px bars from x=10. The first opens with a clef (notes start 60px in), the rest 10px in.
const layout: SystemLayout = {
  measureCount: 4,
  staveWidths: [200, 200, 200, 200],
  noteStartOffsets: [60, 10, 10, 10],
  usableWidths: [120, 170, 170, 170],
  measureX: [],
  columns: [0, 1, 2, 3].map(() => cols([10, 50, 90, 130])),
  totalWidth: 820,
  notePad: 20,
}
const S = surfaceFromLayout(measures, 0, layout, 10, 6)
const STAVE_Y = 48

describe('spawnGesture', () => {
  it('gives each adjustable mark its gesture and leaves the rest click-only', () => {
    expect(spawnGesture(entry('sym.cresc'))).toBe('box')
    expect(spawnGesture(entry('sym.decresc'))).toBe('box')
    expect(spawnGesture(entry('sym.8va'))).toBe('horizontal')
    expect(spawnGesture(entry('orn.trillExt'))).toBe('horizontal')
    expect(spawnGesture(entry('sym.pedalBracket'))).toBe('horizontal')
    expect(spawnGesture(entry('sym.ending1'))).toBe('bars')
    expect(spawnGesture(entry('orn.gliss'))).toBe('free')
    expect(spawnGesture(entry('orn.arpeggio'))).toBe('vertical')
    expect(spawnGesture(entry('dyn.f'))).toBeNull()
    expect(spawnGesture(entry('sym.repeatBegin'))).toBeNull()
  })
})

describe('annotationFromDrag', () => {
  it('hairpin box: width = length, height = opening, line through the middle', () => {
    const a = annotationFromDrag(entry('sym.cresc'), { x: 300, y: 150 }, { x: 420, y: 170 }, S, STAVE_Y, 'h') as LineAnnotation
    expect(a.kind).toBe('line')
    expect(a.anchor.measureId).toBe('m1')
    expect(S.leftX(1) + a.anchor.dx).toBe(300)
    expect(S.leftX(1) + a.endDX).toBe(420)
    expect(a.anchor.dy).toBe(160 - STAVE_Y)
    expect(a.endDY).toBe(160 - STAVE_Y)
    expect(a.opening).toBe(20)
  })

  it('hairpin box dragged right-to-left still starts on the left; tall boxes are capped', () => {
    const a = annotationFromDrag(entry('sym.decresc'), { x: 420, y: 100 }, { x: 300, y: 300 }, S, STAVE_Y, 'h') as LineAnnotation
    expect(S.leftX(1) + a.anchor.dx).toBe(300)
    expect(a.opening).toBe(HAIRPIN_MAX_OPENING)
  })

  it('a level hairpin drag keeps the standard opening', () => {
    const a = annotationFromDrag(entry('sym.cresc'), { x: 300, y: 150 }, { x: 420, y: 152 }, S, STAVE_Y, 'h') as LineAnnotation
    expect(a.opening).toBeUndefined()
  })

  it('horizontal marks stay level at the press height', () => {
    const a = annotationFromDrag(entry('sym.8va'), { x: 250, y: 20 }, { x: 500, y: 60 }, S, STAVE_Y, 'o') as LineAnnotation
    expect(a.anchor.dy).toBe(20 - STAVE_Y)
    expect(a.endDY).toBe(20 - STAVE_Y)
    expect(S.leftX(1) + a.endDX).toBe(500)
    expect(a.endAt?.measures).toBe(1)        // ends in the next bar
  })

  it('endings snap to whole bars; a click covers its one bar', () => {
    const drag = annotationFromDrag(entry('sym.ending1'), { x: 260, y: 10 }, { x: 470, y: 10 }, S, STAVE_Y, 'e') as LineAnnotation
    expect(S.leftX(1) + drag.anchor.dx).toBe(S.leftX(1))
    expect(S.leftX(1) + drag.endDX).toBe(S.rightX(2))
    const tap = annotationFromDrag(entry('sym.ending2'), { x: 300, y: 10 }, { x: 300, y: 10 }, S, STAVE_Y, 'e') as LineAnnotation
    expect(S.leftX(1) + tap.anchor.dx).toBe(S.leftX(1))
    expect(S.leftX(1) + tap.endDX).toBe(S.rightX(1))
  })

  it('glissando runs left to right whichever way it is dragged, at any angle', () => {
    const a = annotationFromDrag(entry('orn.gliss'), { x: 400, y: 60 }, { x: 300, y: 120 }, S, STAVE_Y, 'g') as LineAnnotation
    expect(S.leftX(1) + a.anchor.dx).toBe(300)
    expect(a.anchor.dy).toBe(120 - STAVE_Y)
    expect(a.endDY).toBe(60 - STAVE_Y)
  })

  it('arpeggio ink spans exactly the dragged height', () => {
    const a = annotationFromDrag(entry('orn.arpeggio'), { x: 300, y: 50 }, { x: 300, y: 150 }, S, STAVE_Y, 'a')!
    expect(a.kind).toBe('glyph')
    if (a.kind !== 'glyph') return
    const fs = 30 * (a.scale ?? 1)
    const y = STAVE_Y + a.anchor.dy                   // span centre = baseline
    expect(y - 0.009 * fs * a.scaleY!).toBeCloseTo(150) // ink bottom
    expect(y - 1.367 * fs * a.scaleY!).toBeCloseTo(50)  // ink top
  })
})

describe('repeat signs', () => {
  const repeat = (symbolId: 'sym.repeatBegin' | 'sym.repeatEnd', measureId: string): BarGlyph => ({
    id: symbolId, kind: 'glyph', glyph: 'x', symbolId, scale: BAR_GLYPH_SCALE, anchor: { measureId, dx: 123, dy: 77 },
  })

  it('default to exactly the staff height', () => {
    expect(30 * BAR_GLYPH_SCALE).toBe(STAFF_HEIGHT)
    expect(entry('sym.repeatBegin').scale).toBe(BAR_GLYPH_SCALE)
  })

  it('snap their ink onto the barline whatever px they were stored at', () => {
    const begin = markBoundsOnSurface(repeat('sym.repeatBegin', 'm2'), S, STAVE_Y)!
    expect(begin.x).toBeCloseTo(S.leftX(2))
    const end = markBoundsOnSurface(repeat('sym.repeatEnd', 'm2'), S, STAVE_Y)!
    expect(end.x + end.w).toBeCloseTo(S.rightX(2))
  })

  it('sit after the clef in a bar that opens with one', () => {
    const b = markBoundsOnSurface(repeat('sym.repeatBegin', 'm0'), S, STAVE_Y)!
    expect(b.x).toBeGreaterThan(S.leftX(0) + 16)
    expect(b.x + b.w).toBeLessThanOrEqual(S.noteStartX(0))
  })

  it('are centred on the staff', () => {
    const b = markBoundsOnSurface(repeat('sym.repeatEnd', 'm1'), S, STAVE_Y)!
    expect(b.y).toBeCloseTo(STAVE_Y + STAVE_TOP_OFFSET)
    expect(b.h).toBeCloseTo(STAFF_HEIGHT)
    expect(barGlyphY(repeat('sym.repeatEnd', 'm1'), 0)).toBeCloseTo(STAFF_HEIGHT)
  })

  it('a click goes to the nearest barline', () => {
    // Late in bar 1 → a begin repeat belongs to bar 2; early in bar 1 → an end repeat closes bar 0.
    const late = snapBarGlyph(repeat('sym.repeatBegin', 'm1'), S.rightX(1) - 20, S)
    expect(late.anchor.measureId).toBe('m2')
    const early = snapBarGlyph(repeat('sym.repeatEnd', 'm1'), S.leftX(1) + 20, S)
    expect(early.anchor.measureId).toBe('m0')
    expect(manualX(early, S)).toBeLessThan(S.rightX(0))
  })
})

describe('hairpin opening', () => {
  it('draws the mouth at the set opening', () => {
    const shape = buildLineShape('cresc', 0, 100, 200, 100, { opening: 30 })
    const ys = shape.paths.map(p => Number(p.d.trim().split(/\s+/).at(-1)))
    expect(Math.abs(ys[0] - ys[1])).toBeCloseTo(30)
  })
  it('keeps the standard 16px opening when unset', () => {
    const shape = buildLineShape('cresc', 0, 100, 200, 100)
    const ys = shape.paths.map(p => Number(p.d.trim().split(/\s+/).at(-1)))
    expect(Math.abs(ys[0] - ys[1])).toBeCloseTo(16)
  })
})
