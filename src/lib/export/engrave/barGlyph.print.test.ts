// @vitest-environment jsdom
/**
 * Adjust-while-placing (tasks/todo.md): repeat signs print at staff height and get room after the
 * signatures; a hairpin's user-set opening prints as set.
 */
import { describe, it, expect } from 'vitest'
import { engraveScore } from './index'
import { installFakeCanvas } from '../../../test/fakeCanvas'
import { buildSystemLayout, type StaffSpec } from '../../vexflow/renderer'
import { BAR_GLYPH_SCALE, BEGIN_REPEAT_ROOM, STAFF_HEIGHT } from '../../annotations/barGlyph'
import type { Annotation, Measure, Part, Score } from '../../../types/score'

installFakeCanvas()

const measures = (id: string, n: number): Measure[] => Array.from({ length: n }, (_, i) => ({ id: `${id}-m${i + 1}`, number: i + 1, notes: [] }))
const repeat = (id: string, symbolId: string, measureId: string): Annotation => ({
  id, kind: 'glyph', glyph: symbolId === 'sym.repeatBegin' ? '' : '', symbolId, scale: BAR_GLYPH_SCALE,
  anchor: { measureId, dx: 0, dy: 0 },
})

describe('begin-repeat room in the layout', () => {
  const spec = (ids?: string[]): StaffSpec => ({
    measures: measures('p', 4), keySig: { fifths: 0, mode: 'major' }, timeSig: { beats: 4, beatType: 4 }, clef: 'treble',
    repeatBeginIds: ids ? new Set(ids) : undefined,
  })

  it('widens a signature bar holding a begin repeat by the room, keeping its note area', () => {
    const base = buildSystemLayout([spec()])
    const withRepeat = buildSystemLayout([spec(['p-m1'])])
    expect(withRepeat.noteStartOffsets[0] - base.noteStartOffsets[0]).toBe(BEGIN_REPEAT_ROOM)
    expect(withRepeat.staveWidths[0] - base.staveWidths[0]).toBe(BEGIN_REPEAT_ROOM)
    expect(withRepeat.usableWidths[0]).toBe(base.usableWidths[0])
  })

  it('leaves a plain bar alone (the repeat replaces its barline)', () => {
    const base = buildSystemLayout([spec()])
    const withRepeat = buildSystemLayout([spec(['p-m2'])])
    expect(withRepeat.noteStartOffsets).toEqual(base.noteStartOffsets)
    expect(withRepeat.staveWidths).toEqual(base.staveWidths)
  })
})

describe('print', () => {
  const part: Part = {
    id: 'p', name: 'Flute', instrument: 'flute', clef: 'treble', measures: measures('p', 4),
    annotations: [
      repeat('rb', 'sym.repeatBegin', 'p-m2'),
      repeat('re', 'sym.repeatEnd', 'p-m3'),
      {
        id: 'h', kind: 'line', lineType: 'cresc', opening: 30,
        anchor: { measureId: 'p-m2', dx: 20, dy: 140, at: { beat: 0, off: 0 } }, endDX: 140, endDY: 140,
        endAt: { measures: 0, beat: 3, off: 0 },
      },
    ],
  }
  const score: Score = {
    id: 's', title: 'T', tempo: 100, tempoChanges: [], parts: [part],
    globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 0, mode: 'major' },
  }
  const svg = engraveScore(score, { pageSize: 'letter', transposed: false, measureText: (t, px) => t.length * px * 0.5 })[0].svg
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')

  it('draws repeat signs at exactly the staff height (not the 1.4× print glyph scale)', () => {
    const glyphs = [...doc.querySelectorAll('.aria-mark text')].filter(t => t.textContent === '' || t.textContent === '')
    expect(glyphs).toHaveLength(2)
    for (const g of glyphs) expect(Number(g.getAttribute('font-size'))).toBeCloseTo(STAFF_HEIGHT)
  })

  it("draws the hairpin with its user-set opening", () => {
    const paths = [...doc.querySelectorAll('.aria-mark path')].map(p => p.getAttribute('d') ?? '')
    expect(paths).toHaveLength(2)
    const endY = (d: string) => Number(d.trim().split(/\s+/).at(-1))
    expect(Math.abs(endY(paths[0]) - endY(paths[1]))).toBeCloseTo(30)
  })
})
