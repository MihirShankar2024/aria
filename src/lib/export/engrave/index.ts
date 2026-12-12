/**
 * Print engraving: Score → finished pages of sheet music, as SVG.
 *
 * This is what the PDF export prints. It is deliberately separate from the editor's page mode: the
 * editor stays sized for editing, while paper follows MuseScore's default formatting (see
 * `profile.ts`). The notation itself is drawn by the editor's own core (`drawStaffInto`), so it
 * looks the same — only smaller, denser and laid out like a printed score:
 *
 *   1. Break the score into systems at print density — the first system narrower, to make room for
 *      full instrument names (`paginate`, the same breaker page mode uses).
 *   2. Engrave each system, learning its vertical footprint (`engraveSystem`).
 *   3. Stack the systems onto pages (`planPages`), add the title and page numbers.
 *
 * Every page is one SVG drawn in editor-sized "virtual" px and scaled by `PRINT_SCALE`.
 */
import type { Part, Score } from '../../../types/score'
import { INSTRUMENT_DB } from '../../instruments'
import { buildSystemLayout, EDITOR_SYSTEM_X0, headCenterOffset, sliceStaffSpec, withGlyphScale, type StaffSpec } from '../../vexflow/renderer'
import { deriveBeatAnchors, surfaceFromLayout } from '../../annotations/beatAnchor'
import { paginate, type PagedSystem } from '../../vexflow/pagination'
import { staffGroupsFor, type StaffGroup } from '../../vexflow/staffSpecs'
import type { PageSizeId } from '../pageSize'
import { planPages, type SystemBox } from './pages'
import { PAPER_MM, PRINT_GLYPH_SCALE, PRINT_SCALE, PRINT_SPACING, PRINT_STYLE, PRINT_TEXT, mm, pt, sp } from './profile'
import { engraveSystem } from './system'

export interface PrintPage {
  /** A complete `<svg>` document for the page, sized in CSS px. */
  svg: string
  widthPx: number
  heightPx: number
}

export interface EngraveOptions {
  pageSize: Exclude<PageSizeId, 'fit'>
  /** Follow the editor's Concert/Transposed toggle. */
  transposed: boolean
  /** Width of `text` at `fontPx` in the print text font. Injected so tests need no real fonts. */
  measureText?: (text: string, fontPx: number) => number
}

/** "Trumpet in Bb" → "Trumpet in B♭": print the real accidental signs. */
export function printableName(name: string): string {
  return name
    .replace(/\b([A-G])b\b/g, '$1♭')
    .replace(/\b([A-G])#/g, '$1♯')
}

/** The abbreviated name for systems after the first. */
export function shortNameFor(group: StaffGroup): string {
  const cfg = INSTRUMENT_DB[group.instrument]
  const name = group.name.trim()
  if (cfg?.shortName) {
    if (group.type === 'grand' || name === cfg.displayName) return cfg.shortName
    // "Violin II", "Trumpet in Bb 2": the instrument's abbreviation plus whatever was appended.
    if (name.startsWith(cfg.displayName)) return `${cfg.shortName} ${name.slice(cfg.displayName.length).trim()}`
  }
  // A renamed part: abbreviate its first word, keeping a trailing number ("Fiddle 2" → "Fid. 2").
  const words = name.split(/\s+/)
  const first = words[0] ?? ''
  const abbr = first.length <= 4 ? first : `${first.slice(0, 3)}.`
  const tail = words.length > 1 && /^([IVX]+|\d+)$/.test(words[words.length - 1]) ? ` ${words[words.length - 1]}` : ''
  return abbr + tail
}

let measureCanvas: HTMLCanvasElement | null = null
function canvasMeasure(text: string, fontPx: number): number {
  try {
    measureCanvas ??= document.createElement('canvas')
    const ctx = measureCanvas.getContext('2d')
    if (ctx) {
      ctx.font = `${fontPx}px ${PRINT_TEXT.family}`
      const w = ctx.measureText(text).width
      if (w > 0) return w
    }
  } catch { /* fall through to the estimate */ }
  return text.length * fontPx * 0.52
}

/**
 * Break into systems, the first one at its own (narrower) width. The remainder is re-sliced so
 * signatures in force at the break carry over, then re-numbered back into whole-score indices.
 */
function breakSystems(specs: StaffSpec[], firstWidth: number, restWidth: number): PagedSystem[] {
  const opts = { spacing: PRINT_SPACING, lastSystemFill: 0.3, restateTimeSig: false }
  const [first] = paginate(specs, firstWidth, opts)
  if (!first) return []
  const total = specs.reduce((mx, st) => Math.max(mx, st.measures.length), 0)
  if (first.end >= total) return [first]
  const rest = paginate(specs.map(st => sliceStaffSpec(st, { start: first.end, end: total }, { restateTimeSig: false })), restWidth, opts)
  return [first, ...rest.map(s => ({ ...s, start: s.start + first.end, end: s.end + first.end }))]
}

export function engraveScore(score: Score, opts: EngraveOptions): PrintPage[] {
  // Glyphs at true engraving size for the whole run — layout measures them, so it must see the
  // same size the drawing does. Beat anchors for older marks are derived first, at editor size.
  const anchored = withEditorBeatAnchors(score, opts.transposed)
  return withGlyphScale(PRINT_GLYPH_SCALE, () => engravePages(anchored, opts))
}

/**
 * Hand-placed marks that predate beat anchors only know their px offset in the editor's scroll
 * layout. Resolve those to beats against that layout — at the editor's glyph size — so print can
 * place them on its own columns. Marks that already carry anchors are untouched.
 */
export function withEditorBeatAnchors(score: Score, transposed: boolean): Score {
  const groups = staffGroupsFor(score, transposed)
  const editorLayout = buildSystemLayout(groups.flatMap(g => g.staves.map(s => s.spec)))
  const head = headCenterOffset()
  const byPart = new Map<string, Part>()
  for (const g of groups) {
    for (const st of g.staves) {
      const anns = st.part.annotations
      if (!anns?.length) continue
      const surface = surfaceFromLayout(st.spec.measures, 0, editorLayout, EDITOR_SYSTEM_X0, head)
      const derived = deriveBeatAnchors(anns, surface)
      if (derived !== anns) byPart.set(st.part.id, { ...st.part, annotations: derived })
    }
  }
  return byPart.size ? { ...score, parts: score.parts.map(p => byPart.get(p.id) ?? p) } : score
}

function engravePages(score: Score, opts: EngraveOptions): PrintPage[] {
  const measure = opts.measureText ?? canvasMeasure
  const paper = PAPER_MM[opts.pageSize]
  const pageW = mm(paper.w)
  const pageH = mm(paper.h)
  const margin = mm(PRINT_STYLE.marginMm)

  const groups = staffGroupsFor(score, opts.transposed)
  const specs = groups.flatMap(g => g.staves.map(s => s.spec))

  // Name columns: full names on system 1, abbreviations after.
  const namePx = pt(PRINT_TEXT.instrumentPt)
  const fullNames = groups.map(g => printableName(g.name))
  const shortNames = groups.map(g => printableName(shortNameFor(g)))
  const widest = (names: string[]) => Math.max(0, ...names.map(n => measure(n, namePx * PRINT_SCALE) / PRINT_SCALE))
  const furniture = sp(PRINT_STYLE.bracketWidth + PRINT_STYLE.nameGap)
  const firstX0 = margin + Math.max(sp(PRINT_STYLE.firstSystemIndent), widest(fullNames) + furniture)
  const restX0 = margin + widest(shortNames) + furniture
  const right = pageW - margin

  // `paginate` widths include the layout's fixed 10px side margins (LEFT_MARGIN + RIGHT_MARGIN);
  // the staves themselves run from x0 to the right page margin.
  const SIDE = 20
  const systems = breakSystems(specs, right - firstX0 + SIDE, right - restX0 + SIDE)

  const engraved = systems.map((sys, i) => {
    const first = i === 0
    return engraveSystem({
      score,
      groups,
      range: sys,
      layout: sys.layout,
      x0: first ? firstX0 : restX0,
      labels: first ? fullNames : shortNames,
      measureNumber: !first,
      isLast: i === systems.length - 1,
    })
  })

  // The new-score placeholder is not a title anyone chose; leave the header empty for it.
  const rawTitle = score.title?.trim() ?? ''
  const title = rawTitle === 'Untitled' ? '' : rawTitle
  const plans = planPages(engraved.map((e): SystemBox => ({ above: e.above, block: e.block, below: e.below })), {
    pageHeight: pageH,
    margin,
    titleBlock: title ? sp(PRINT_STYLE.titleFrame) : 0,
  })

  const widthPx = Math.round(pageW * PRINT_SCALE)
  const heightPx = Math.round(pageH * PRINT_SCALE)
  const textAttrs = `font-family='${PRINT_TEXT.family}' fill="#000"`

  return plans.map((plan, p) => {
    const parts: string[] = []
    if (p === 0 && title) {
      const y = margin + sp(PRINT_STYLE.titleFrame) / 2 + pt(PRINT_TEXT.titlePt) * 0.35
      parts.push(`<text x="${pageW / 2}" y="${y}" text-anchor="middle" font-size="${pt(PRINT_TEXT.titlePt)}" ${textAttrs}>${escapeXml(title)}</text>`)
    }
    if (p > 0) {
      // Page numbers from page 2, in the top outer corner: odd pages right, even pages left.
      const odd = (p + 1) % 2 === 1
      const y = margin / 2 + pt(PRINT_TEXT.pageNumberPt) * 0.35
      parts.push(`<text x="${odd ? right : margin}" y="${y}" text-anchor="${odd ? 'end' : 'start'}" font-size="${pt(PRINT_TEXT.pageNumberPt)}" ${textAttrs}>${p + 1}</text>`)
    }
    for (const placed of plan.systems) {
      parts.push(`<g transform="translate(0 ${placed.topLineY})">${engraved[placed.index].markup}</g>`)
    }
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${widthPx}" height="${heightPx}" viewBox="0 0 ${pageW} ${pageH}">` +
      `<rect width="${pageW}" height="${pageH}" fill="#fff"/>${parts.join('')}</svg>`
    return { svg, widthPx, heightPx }
  })
}

function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]!))
}
