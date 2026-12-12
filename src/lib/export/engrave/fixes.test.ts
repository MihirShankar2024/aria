// @vitest-environment jsdom
/**
 * Regression tests for the PDF audit fixes (tasks/todo.md, "PDF audit backlog"). Each block names
 * the backlog item it guards.
 */
import { describe, it, expect } from 'vitest'
import { engraveScore, shortNameFor } from './index'
import { PRINT_GLYPH_SCALE, PRINT_SPACING, PRINT_TEXT_SCALE } from './profile'
import { installFakeCanvas } from '../../../test/fakeCanvas'
import { buildSystemLayout, sliceStaffSpec, withGlyphScale, type StaffSpec } from '../../vexflow/renderer'
import { buildLineShape, HAIRPIN_HALF_OPENING } from '../../annotations/lineShapes'
import { staffGroupsFor } from '../../vexflow/staffSpecs'
import { scoreReducer } from '../../../state/scoreReducer'
import type { Annotation, Measure, Note, NoteEvent, Part, Score, Tie, TimeSig } from '../../../types/score'

installFakeCanvas()

// ── builders ──────────────────────────────────────────────────────────────────
let n = 0
const note = (dur: NoteEvent['duration'], step: 'C' | 'D' | 'E' | 'F' | 'G' | 'A' | 'B' = 'G', octave = 4, extra: Partial<Note> = {}): Note => ({
  id: `n${n++}`, type: 'note', duration: dur, dots: 0, tied: false, voice: 1,
  pitches: [{ id: `p${n++}`, step, octave, accidental: null }], ...extra,
})
const part = (id: string, name: string, instrument: string, bars: NoteEvent[][], extra: Partial<Part> = {}): Part => ({
  id, name, instrument, clef: 'treble',
  measures: bars.map((notes, i): Measure => ({ id: `${id}-m${i + 1}`, number: i + 1, notes })),
  ...extra,
})
const score = (parts: Part[], extra: Partial<Score> = {}): Score => ({
  id: 's', title: 'T', tempo: 100, tempoChanges: [],
  globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 0, mode: 'major' }, parts, ...extra,
})
const quarters = () => [note('quarter'), note('quarter'), note('quarter'), note('quarter')]
const measureText = (text: string, px: number) => text.length * px * 0.5
const pagesOf = (s: Score) => engraveScore(s, { pageSize: 'letter', transposed: false, measureText })
const parse = (svg: string) => new DOMParser().parseFromString(svg, 'image/svg+xml')
const systemsOf = (svg: string) => [...parse(svg).querySelectorAll('svg > g[transform]')]
const count = (el: Element | Document, sel: string) => el.querySelectorAll(sel).length
/** The automatic measure number printed at a system's start (the only all-digit text outside marks). */
const systemNumber = (sys: Element) =>
  Number([...sys.querySelectorAll('text')].find(t => /^\d+$/.test(t.textContent ?? '') && !t.closest('.aria-mark'))?.textContent)

// ── P1 #1: ties and slurs across a system break ───────────────────────────────
describe('ties across system breaks', () => {
  it('draws both halves of every tie that crosses a break', () => {
    const bars = Array.from({ length: 24 }, () => [note('whole')])
    const notes = bars.map(b => b[0] as Note)
    const ties: Tie[] = notes.slice(0, -1).map((a, i) => ({
      id: `t${i}`, from: { note: a.id, pitch: a.pitches[0].id }, to: { note: notes[i + 1].id, pitch: notes[i + 1].pitches[0].id },
    }))
    const pages = pagesOf(score([part('v', 'Violin', 'violin', bars, { ties })]))
    const systems = pages.flatMap(p => systemsOf(p.svg))
    expect(systems.length).toBeGreaterThan(1)
    const drawn = systems.reduce((sum, s) => sum + count(s, '.vf-stavetie'), 0)
    // 23 ties; each break between systems splits one of them into two halves.
    expect(drawn).toBe(23 + (systems.length - 1))
  })

  it('splits a slur too, and leaves ties with no end on a system alone', () => {
    const bars = Array.from({ length: 24 }, () => quarters())
    const flat = bars.flat() as Note[]
    // One slur from the last note of bar 2 to the first of bar 22: it crosses several systems.
    const slur: Tie = { id: 's', from: { note: flat[7].id, pitch: flat[7].pitches[0].id }, to: { note: flat[84].id, pitch: flat[84].pitches[0].id } }
    const pages = pagesOf(score([part('v', 'Violin', 'violin', bars, { ties: [slur] })]))
    const systems = pages.flatMap(p => systemsOf(p.svg))
    const withCurve = systems.filter(s => count(s, '.vf-stavetie') > 0)
    // Exactly two pieces: out of the first system, into the last. Systems in between have neither
    // end (a known limitation: no middle piece) and draw nothing.
    expect(withCurve).toHaveLength(2)
  })
})

// ── P1 #2: line marks across a system break ───────────────────────────────────
describe('line marks across system breaks', () => {
  const longHairpin = (): Annotation => ({
    id: 'h', kind: 'line', lineType: 'cresc', anchor: { measureId: 'v-m3', dx: 60, dy: 130 }, endDX: 2000, endDY: 130,
  })
  it('draws a piece on each system it spans, inside the page', () => {
    const bars = Array.from({ length: 24 }, () => quarters())
    const pages = pagesOf(score([part('v', 'Violin', 'violin', bars, { annotations: [longHairpin()] })]))
    const systems = pages.flatMap(p => systemsOf(p.svg))
    const withMark = systems.filter(s => count(s, '.aria-mark') > 0)
    expect(withMark.length).toBeGreaterThanOrEqual(2)
    // No path of the mark reaches past the page width.
    const pageWidth = Number(parse(pages[0].svg).documentElement.getAttribute('viewBox')!.split(' ')[2])
    for (const s of withMark) {
      for (const p of s.querySelectorAll('.aria-mark path')) {
        const xs = [...p.getAttribute('d')!.matchAll(/[ML] ([\d.-]+)/g)].map(m => Number(m[1]))
        expect(Math.max(...xs)).toBeLessThanOrEqual(pageWidth)
      }
    }
  })
})

describe('line shapes', () => {
  // #7: a fixed mouth, not a 30° angle.
  it('caps a long hairpin at a fixed opening, keeps short ones as wedges', () => {
    const mouth = (len: number) => {
      const s = buildLineShape('cresc', 0, 100, len, 100)
      const ys = s.paths.map(p => Number(p.d.trim().split(/\s+/).at(-1)))
      return Math.abs(ys[0] - ys[1]) / 2
    }
    expect(mouth(800)).toBeCloseTo(HAIRPIN_HALF_OPENING)
    expect(mouth(20)).toBeLessThan(HAIRPIN_HALF_OPENING)
    expect(mouth(20)).toBeGreaterThan(0)
  })

  it('leaves every non-hairpin editor shape exactly as before', () => {
    expect(buildLineShape('ottava8va', 0, 10, 100, 10)).toEqual({
      paths: [{ d: 'M 22 10 L 100 10 L 100 20', dashed: true }],
      glyphs: [{ x: 0, y: 16, text: String.fromCodePoint(0xe511), size: 22 }],
    })
    expect(buildLineShape('ending1', 0, 10, 100, 10)).toEqual({
      paths: [{ d: 'M 0 20 L 0 10 L 100 10 L 100 20' }],
      texts: [{ x: 6, y: 24, text: '1.', size: 13 }],
    })
    expect(buildLineShape('pedalBracket', 0, 10, 100, 10)).toEqual({ paths: [{ d: 'M 0 10 L 0 20 L 100 20 L 100 10' }] })
    expect(buildLineShape('trillExt', 0, 10, 100, 10).paths[0].d).toBe('M 16 10 L 100 10')
  })

  it('drops the hook where a piece continues, and opens a hairpin piece by its share', () => {
    const cont = { t0: 0.5, t1: 1, continuesBefore: true, continuesAfter: false }
    expect(buildLineShape('ending1', 0, 10, 100, 10, { segment: cont }).texts).toEqual([])
    expect(buildLineShape('ottava8va', 0, 10, 100, 10, { segment: { ...cont, continuesAfter: true } }).paths[0].d).toBe('M 22 10 L 100 10')
    const half = buildLineShape('cresc', 0, 100, 100, 100, { segment: { t0: 0, t1: 0.5, continuesBefore: false, continuesAfter: true } })
    const end = half.paths.map(p => Number(p.d.trim().split(/\s+/).at(-1)))
    expect(Math.abs(end[0] - end[1]) / 2).toBeCloseTo(HAIRPIN_HALF_OPENING / 2)
  })
})

// ── P1 #3: beamed notes are not sized for flags ───────────────────────────────
describe('beam-aware spacing', () => {
  it('sizes a bar of beamed eighths narrower than if every eighth were flagged', () => {
    const eighths = Array.from({ length: 8 }, () => note('eighth', 'C', 5))
    const spec: StaffSpec = {
      measures: [{ id: 'm', number: 1, notes: eighths }],
      keySig: { fifths: 0, mode: 'major' }, timeSig: { beats: 4, beatType: 4 }, clef: 'treble',
    }
    withGlyphScale(PRINT_GLYPH_SCALE, () => {
      const beamed = buildSystemLayout([spec], { spacing: PRINT_SPACING })
      const flagged = buildSystemLayout([spec], { spacing: { ...PRINT_SPACING, beamAwareExtents: false } })
      expect(beamed.columns[0].minWidth).toBeLessThan(flagged.columns[0].minWidth)
    })
  })
})

// ── P2 #4/#5: text at print size, scaled marks pushed off the staff ───────────
describe('text and glyph marks', () => {
  const marks: Annotation[] = [
    { id: 'x', kind: 'text', text: 'espressivo', symbolId: 'text.expr', anchor: { measureId: 'v-m1', dx: 80, dy: 150 }, style: { fontFamily: 'serif', fontSize: 16, bold: false, italic: true } },
    { id: 'f', kind: 'glyph', glyph: '', symbolId: 'dyn.f', anchor: { measureId: 'v-m1', dx: 40, dy: 150 } },
  ]
  const page = () => parse(pagesOf(score([part('v', 'Violin', 'violin', [quarters(), quarters()], { annotations: marks })]))[0].svg)

  it('prints editor text at the print text scale (16px → 11pt)', () => {
    const t = [...page().querySelectorAll('.aria-mark text')].find(e => e.textContent === 'espressivo')!
    expect(Number(t.getAttribute('font-size'))).toBeCloseTo(16 * PRINT_TEXT_SCALE)
  })

  it('keeps a mark centred where the editor puts it (no push away from the staff)', () => {
    const doc = page()
    const f = [...doc.querySelectorAll('.aria-mark text')].find(e => e.textContent === '\ue522')!
    const t = [...doc.querySelectorAll('.aria-mark text')].find(e => e.textContent === 'espressivo')!
    // Both were placed at the same dy, so both centres sit at the same height.
    expect(Number(t.getAttribute('y'))).toBeCloseTo(Number(f.getAttribute('y')))
  })
})

// ── P2 #6: courtesy signatures ────────────────────────────────────────────────
describe('courtesy signatures', () => {
  const ts34: TimeSig = { beats: 3, beatType: 4 }

  it('a print slice that ends before a meter or key change carries a courtesy', () => {
    const measures: Measure[] = Array.from({ length: 6 }, (_, i) => ({
      id: `m${i}`, number: i + 1, notes: [],
      ...(i === 3 ? { timeSig: ts34, keySig: { fifths: 2, mode: 'major' as const } } : {}),
    }))
    const spec: StaffSpec = { measures, keySig: { fifths: 0, mode: 'major' }, timeSig: { beats: 4, beatType: 4 }, clef: 'treble' }
    expect(sliceStaffSpec(spec, { start: 0, end: 3 }, { restateTimeSig: false }).courtesy).toEqual({ keySig: { key: 'D', cancel: 'C' }, timeSig: '3/4' })
    expect(sliceStaffSpec(spec, { start: 0, end: 2 }, { restateTimeSig: false }).courtesy).toBeUndefined()
    expect(sliceStaffSpec(spec, { start: 0, end: 3 }).courtesy).toBeUndefined()   // editor: never
  })

  it('reserves room for it: the note areas do not shrink under the courtesy', () => {
    const measures: Measure[] = Array.from({ length: 3 }, (_, i) => ({ id: `m${i}`, number: i + 1, notes: quarters() }))
    const base: StaffSpec = { measures, keySig: { fifths: 0, mode: 'major' }, timeSig: { beats: 4, beatType: 4 }, clef: 'treble' }
    const plain = buildSystemLayout([base], { spacing: PRINT_SPACING })
    const withCourtesy = buildSystemLayout([{ ...base, courtesy: { timeSig: '3/4' } }], { spacing: PRINT_SPACING })
    expect(withCourtesy.staveWidths[2]).toBeGreaterThan(plain.staveWidths[2])
    expect(withCourtesy.usableWidths[2]).toBeCloseTo(plain.usableWidths[2], 0)
  })

  it('prints the new meter at the end of the line before the change', () => {
    const bars = Array.from({ length: 30 }, () => quarters())
    const p = part('v', 'Violin', 'violin', bars)
    // Find where the second system starts, then change the meter there.
    const firstBreak = systemNumber(systemsOf(pagesOf(score([p]))[0].svg)[1]) - 1   // 0-based index
    expect(firstBreak).toBeGreaterThan(0)
    p.measures[firstBreak] = { ...p.measures[firstBreak], notes: [note('half'), note('quarter')], timeSig: ts34 }
    const systems = systemsOf(pagesOf(score([p]))[0].svg)
    // System 1: opening 4/4 plus the courtesy 3/4.
    expect(count(systems[0], '.vf-timesignature')).toBe(2)
    expect(count(systems[1], '.vf-timesignature')).toBe(1)
  })
})

// ── P3 #8: measure rests centred ─────────────────────────────────────────────
describe('measure rests', () => {
  it('centres a bar holding a single rest', () => {
    const rest: NoteEvent = { id: 'r', type: 'rest', duration: 'whole', dots: 0, voice: 1 }
    const doc = parse(pagesOf(score([part('v', 'Violin', 'violin', [quarters(), [rest], quarters()])]))[0].svg)
    const staves = [...doc.querySelectorAll('.vf-stave')]
    const restNote = [...doc.querySelectorAll('.vf-stavenote')].find(el => !el.querySelector('.vf-stem') && el.querySelector('text'))
    expect(restNote).toBeDefined()
    // The rest's glyph sits right of the measure's first quarter of width.
    const bar2 = staves[1].querySelector('path')!.getAttribute('d')!
    const barX = Number(/M([\d.]+)/.exec(bar2)?.[1] ?? 0)
    const restX = Number(restNote!.querySelector('text')!.getAttribute('x'))
    expect(restX).toBeGreaterThan(barX + 40)
  })
})

// ── P3 #9: abbreviations ─────────────────────────────────────────────────────
describe('abbreviated names', () => {
  it('keeps a numbered part distinct', () => {
    const groups = staffGroupsFor(score([
      part('a', 'Violin II', 'violin', [quarters()]),
      part('b', 'Trumpet in Bb 2', 'trumpet_bb', [quarters()]),
      part('c', 'Fiddle 2', 'violin', [quarters()]),
    ]), false)
    expect(groups.map(shortNameFor)).toEqual(['Vln. II', 'Tpt. 2', 'Fid. 2'])
  })
})

// ── P3 #12: a hand-placed measure-number box suppresses the automatic number ──
describe('measure numbers', () => {
  it('does not print the system number twice when the user boxed it', () => {
    const bars = Array.from({ length: 24 }, () => quarters())
    const plain = systemsOf(pagesOf(score([part('v', 'Violin', 'violin', bars)]))[0].svg)
    const second = systemNumber(plain[1])
    const box: Annotation = { id: 'b', kind: 'measureNumber', anchor: { measureId: `v-m${second}`, dx: 20, dy: 10 } }
    const withBox = systemsOf(pagesOf(score([part('v', 'Violin', 'violin', bars, { annotations: [box] })]))[0].svg)
    const numbers = [...withBox[1].querySelectorAll('text')].filter(t => t.textContent === String(second))
    expect(numbers).toHaveLength(1)   // just the box
  })
})

// ── P3 #13 / editor follow-up: beat anchors ──────────────────────────────────
describe('beat anchors', () => {
  it('the reducer keeps `at` on move and records `endAt` on stretch', () => {
    const line: Annotation = { id: 'l', kind: 'line', lineType: 'cresc', anchor: { measureId: 'v-m1', dx: 10, dy: 100 }, endDX: 90, endDY: 100 }
    let s = score([part('v', 'Violin', 'violin', [quarters()], { annotations: [line] })])
    s = scoreReducer(s, { type: 'MOVE_ANNOTATION', partId: 'v', id: 'l', anchor: { measureId: 'v-m1', dx: 20, dy: 100, at: { beat: 1.5, off: 0 } } })
    expect(s.parts[0].annotations?.[0].anchor.at).toEqual({ beat: 1.5, off: 0 })
    s = scoreReducer(s, { type: 'STRETCH_ANNOTATION', partId: 'v', id: 'l', endDX: 150, endDY: 100, endAt: { measures: 1, beat: 2, off: 0 } })
    const ann = s.parts[0].annotations?.[0]
    expect(ann?.kind === 'line' && ann.endAt).toEqual({ measures: 1, beat: 2, off: 0 })
  })
}
)
