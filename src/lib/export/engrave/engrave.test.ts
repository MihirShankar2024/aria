// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { engraveScore, printableName, shortNameFor } from './index'
import { buildExportFixture } from '../__fixtures__/score'
import { installFakeCanvas } from '../../../test/fakeCanvas'
import { staffGroupsFor } from '../../vexflow/staffSpecs'
import type { NoteEvent, Part, Score } from '../../../types/score'

installFakeCanvas()

const measureText = (text: string, px: number) => text.length * px * 0.5

/** A plain two-instrument score of `bars` measures of quarter notes. */
function quarters(bars: number, title = 'Study'): Score {
  const part = (id: string, name: string, instrument: string): Part => ({
    id, name, instrument, clef: 'treble',
    measures: Array.from({ length: bars }, (_, i) => ({
      id: `${id}-m${i + 1}`,
      number: i + 1,
      notes: Array.from({ length: 4 }, (_, k): NoteEvent => ({
        id: `${id}-${i}-${k}`, type: 'note', duration: 'quarter', dots: 0, tied: false, voice: 1,
        pitches: [{ id: `${id}-${i}-${k}-p`, step: 'G', octave: 4, accidental: null }],
      })),
    })),
  })
  return {
    id: 's', title, tempo: 100, tempoChanges: [],
    globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 0, mode: 'major' },
    parts: [part('tpt', 'Trumpet in Bb', 'trumpet_bb'), part('vln', 'Violin', 'violin')],
  }
}

const pagesOf = (score: Score) => engraveScore(score, { pageSize: 'letter', transposed: true, measureText })
const parse = (svg: string) => new DOMParser().parseFromString(svg, 'image/svg+xml')
const texts = (svg: string) => [...parse(svg).querySelectorAll('text')].map(t => t.textContent ?? '')

describe('engraveScore', () => {
  it('produces Letter-sized SVG pages', () => {
    const [page] = pagesOf(quarters(4))
    expect(page.widthPx).toBe(816)
    expect(page.heightPx).toBe(1056)
    expect(page.svg.startsWith('<svg')).toBe(true)
  })

  it('prints A4 at A4 size', () => {
    const [page] = engraveScore(quarters(4), { pageSize: 'a4', transposed: true, measureText })
    expect(page.widthPx).toBe(794)
    expect(page.heightPx).toBe(1123)
  })

  it('titles page 1 only, and skips the new-score placeholder title', () => {
    const pages = pagesOf(quarters(120, 'My Piece'))
    expect(pages.length).toBeGreaterThan(1)
    expect(texts(pages[0].svg)).toContain('My Piece')
    expect(texts(pages[1].svg)).not.toContain('My Piece')
    expect(texts(pagesOf(quarters(4, 'Untitled'))[0].svg)).not.toContain('Untitled')
  })

  it('numbers pages from page 2', () => {
    const pages = pagesOf(quarters(120))
    expect(texts(pages[0].svg)).not.toContain('1')
    expect(texts(pages[1].svg)).toContain('2')
  })

  it('names instruments in full on the first system and abbreviated after', () => {
    const [page] = pagesOf(quarters(24))
    const t = texts(page.svg)
    // The trumpet's flat is set as a Bravura glyph inside the name.
    expect(t).toContain('Trumpet in B')
    expect(t).toContain('Violin')
    expect(t).toContain('Tpt.')
    expect(t).toContain('Vln.')
  })

  it('states the time signature once, not at every system', () => {
    const [page] = pagesOf(quarters(24))
    const doc = parse(page.svg)
    const systems = doc.querySelectorAll('svg > g[transform]')
    expect(systems.length).toBeGreaterThan(1)
    const timeSigs = (g: Element) => g.querySelectorAll('.vf-timesignature').length
    expect(timeSigs(systems[0])).toBe(2)          // one per staff
    expect(timeSigs(systems[1])).toBe(0)
  })

  it('fits several quarter-note measures per system (MuseScore-like density)', () => {
    const [page] = pagesOf(quarters(24))
    const systems = parse(page.svg).querySelectorAll('svg > g[transform]')
    const measuresPerSystem = 24 / systems.length
    expect(measuresPerSystem).toBeGreaterThanOrEqual(4)
  })

  it('draws no editing aids', () => {
    // The editor's faint ledger guides are stroked rgba(0,0,0,0.22).
    for (const page of pagesOf(buildExportFixture())) expect(page.svg).not.toContain('0.22')
  })

  it('engraves the fixture (grand staff, tuplet, ties, marks) without losing parts', () => {
    const pages = pagesOf(buildExportFixture())
    expect(pages).toHaveLength(1)
    const t = texts(pages[0].svg)
    expect(t).toContain('Piano')
    expect(t.some(s => s.startsWith('Trumpet'))).toBe(true)
    expect(pages[0].svg).toContain('aria-mark')   // the dynamic and the hairpin
  })

  it('escapes XML-hostile titles', () => {
    const [page] = pagesOf(buildExportFixture())
    expect(() => parse(page.svg)).not.toThrow()
    expect(texts(page.svg)).toContain('Fixture & "Test" Piece')
  })
})

describe('instrument names', () => {
  it('prints accidentals as signs', () => {
    expect(printableName('Trumpet in Bb')).toBe('Trumpet in B♭')
    expect(printableName('Alto Saxophone (Eb)')).toBe('Alto Saxophone (E♭)')
    expect(printableName('Bassoon')).toBe('Bassoon')
  })

  it('abbreviates from the instrument, or from a renamed part', () => {
    const [tpt, vln] = staffGroupsFor(quarters(1), true)
    expect(shortNameFor(tpt)).toBe('Tpt.')
    expect(shortNameFor(vln)).toBe('Vln.')
    expect(shortNameFor({ ...vln, name: 'Fiddle Solo' })).toBe('Fid.')
  })
})

describe('glyph scale isolation', () => {
  it('leaves the editor\'s drawing exactly as it was after a print', async () => {
    const { renderStaff } = await import('../../vexflow/renderer')
    const { MetricsDefaults, VexFlow } = await import('vexflow')
    const score = buildExportFixture()
    const tpt = score.parts[0]
    const draw = () => {
      const el = document.createElement('div')
      renderStaff({ container: el, measures: tpt.measures, timeSig: score.globalTimeSig, keySig: score.globalKeySig, ties: tpt.ties })
      return el.innerHTML.replace(/vf-auto\d+/g, '')
    }
    const before = draw()
    const fontSize = MetricsDefaults.fontSize
    const stem = VexFlow.STEM_HEIGHT
    pagesOf(score)
    expect(MetricsDefaults.fontSize).toBe(fontSize)
    expect(VexFlow.STEM_HEIGHT).toBe(stem)
    expect(draw()).toBe(before)
  })

  it('draws print noteheads larger than the editor\'s', async () => {
    const { MetricsDefaults } = await import('vexflow')
    const [page] = pagesOf(quarters(4))
    // VexFlow writes each glyph's font size onto its <text>; print glyphs use the scaled size.
    expect(page.svg).toContain(`font-size="${MetricsDefaults.fontSize * 1.4}pt"`)
  })
})
