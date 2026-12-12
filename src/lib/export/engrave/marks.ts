/**
 * Annotations (dynamics, ornaments, text, hairpins, …) on paper.
 *
 * The editor draws these as an HTML overlay; paper needs them inside the page SVG. Positions come
 * from the same sources the editor uses, so a mark lands exactly where it sits in the editor:
 *
 *  - Hand-placed marks resolve through their beat anchor (`anchor.at`, see beatAnchor.ts) against
 *    this system's own note columns — over beat 4 in the editor is over beat 4 on paper, however
 *    differently the bar is spaced. Heights (`dy`) are staff-relative and carry over unchanged.
 *  - AI marks are placed by the same auto-placement engine, from this system's note geometry.
 *  - Line marks can cross a line break: each system draws its piece (`manualLinePiece`).
 *
 * Glyphs print at the notes' scale and text at real point sizes (see profile), both centred on the
 * same point as in the editor.
 */
import type { Annotation, GlyphAnnotation, LineAnnotation, Measure } from '../../../types/score'
import { barGlyphBounds, barGlyphY, isBarGlyph } from '../../annotations/barGlyph'
import { layoutMeasureMarks, type EventGeom, type MeasureGeom, type ResolvedPlacement } from '../../annotations/placement'
import { buildLineShape, type LineShapeOptions } from '../../annotations/lineShapes'
import { manualLinePiece, manualX, type MarkSurface } from '../../annotations/beatAnchor'
import type { Rect } from '../../annotations/geometry'
import type { DrawnStaff, MeasureRange } from '../../vexflow/renderer'
import { PRINT_GLYPH_SCALE, PRINT_TEXT_SCALE } from './profile'

const INK = '#18181b'
const SVG_NS = 'http://www.w3.org/2000/svg'

/** Editor glyph font size (AnnotationsLayer). */
const EDITOR_GLYPH_PX = 30

/** A mark resolved to absolute virtual px. (x, y) is the mark's centre; lines also carry an end. */
export interface PlacedMark {
  ann: Annotation
  x: number
  y: number
  x2?: number
  y2?: number
  /** For measure-number boxes: the number it shows. */
  number?: number
  /** For a line mark crossing a system break: which piece of it this is. */
  segment?: LineShapeOptions['segment']
}

export interface ResolveMarksInput {
  /** The part's marks, with beat anchors derived (see `deriveBeatAnchors`). */
  annotations: Annotation[]
  /** This staff's measures for this system (system-local, index 0 = first measure drawn). */
  measures: Measure[]
  /** The staff's whole part, in display space — to follow AI line marks across systems. */
  partMeasures: Measure[]
  /** This system's measures as whole-part indices. */
  range: MeasureRange
  drawn: DrawnStaff
  /** This system's layout, as a mark surface. */
  surface: MarkSurface
  /** VexFlow stave y this staff was drawn at — the origin of a manual mark's `dy`. */
  staveY: number
  topLineY: number
  bottomLineY: number
}

export function resolveMarks(input: ResolveMarksInput): PlacedMark[] {
  const { annotations, measures, drawn, staveY, range, surface } = input
  if (annotations.length === 0) return []
  const localIndex = new Map(measures.map((m, i) => [m.id, i]))
  const globalIndex = new Map(input.partMeasures.map((m, i) => [m.id, i]))
  const eventMeasure = new Map<string, number>()
  input.partMeasures.forEach((m, i) => m.notes.forEach(ev => eventMeasure.set(ev.id, i)))

  // Auto-placed (AI) marks: the same engine and geometry inputs as StaffCanvas.
  const measuresMap = new Map<string, MeasureGeom>()
  measures.forEach((m, i) => {
    const g = drawn.measures[i]
    if (!g) return
    const noteYs = drawn.notes.filter(n => n.measureIndex === i && n.type === 'note').flatMap(n => n.ys)
    measuresMap.set(m.id, {
      measureId: m.id, leftX: g.x, noteStartX: g.noteStartX, rightX: g.x + g.width,
      topNoteY: noteYs.length ? Math.min(...noteYs) : null,
      bottomNoteY: noteYs.length ? Math.max(...noteYs) : null,
    })
  })
  const eventsMap = new Map<string, EventGeom>()
  for (const n of drawn.notes) {
    eventsMap.set(n.id, { x: n.cx, topY: Math.min(...n.ys), bottomY: Math.max(...n.ys), stemTopY: n.stemTopY, stemBottomY: n.stemBottomY })
  }
  const auto: Map<string, ResolvedPlacement> = layoutMeasureMarks(
    annotations.filter(a => localIndex.has(a.anchor.measureId)),
    { staff: { topY: input.topLineY, bottomY: input.bottomLineY }, measures: measuresMap, events: eventsMap },
  )

  const out: PlacedMark[] = []
  for (const ann of annotations) {
    if (ann.kind === 'line') {
      if (ann.anchor.auto) {
        out.push(...autoLineSegment(ann))
      } else {
        const piece = manualLinePiece(ann, surface, staveY)
        if (piece) out.push({ ann, x: piece.x1, y: piece.y1, x2: piece.x2, y2: piece.y2, segment: piece.segment })
      }
      continue
    }
    const i = localIndex.get(ann.anchor.measureId)
    if (i === undefined || !drawn.measures[i]) continue   // on another system
    const number = ann.kind === 'measureNumber' ? measures[i].number : undefined
    // Repeat signs snap to their barline and the staff, however they were placed (see barGlyph).
    if (isBarGlyph(ann)) {
      const x = manualX(ann, surface)
      if (x !== undefined) out.push({ ann, x, y: barGlyphY(ann, input.topLineY) })
      continue
    }
    const placed = ann.anchor.auto ? auto.get(ann.id) : undefined
    const x = placed ? placed.x : manualX(ann, surface)
    if (x === undefined) continue
    out.push({ ann, x, y: placed ? placed.y : staveY + ann.anchor.dy, number })
  }
  return out

  /**
   * The piece of an AI line mark (gliss, trill extension) on this system. The engine resolves what
   * is drawn here; an end note on another system is found by its measure, and the line is cut at
   * the system edge. Heights are kept staff-relative; a gliss cut at a break runs flat.
   */
  function autoLineSegment(ann: LineAnnotation): PlacedMark[] {
    const ms = globalIndex.get(ann.anchor.measureId)
    if (ms === undefined) return []
    const placed = auto.get(ann.id)
    const local = (gi: number) => gi >= range.start && gi < range.end && !!drawn.measures[gi - range.start]
    const me = (ann.endEventId !== undefined ? eventMeasure.get(ann.endEventId) : undefined) ?? ms
    const endEv = ann.endEventId ? eventsMap.get(ann.endEventId) : undefined
    const frac = (gi: number, x: number) => {
      const g = drawn.measures[gi - range.start]
      return g ? Math.min(0.999, Math.max(0, (x - g.x) / g.width)) : 0
    }
    const startX = placed && local(ms) ? placed.x : undefined
    const endX = local(me) ? (endEv ? endEv.x : me === ms ? placed?.x2 : undefined) : undefined
    let pStart = ms + (startX !== undefined ? frac(ms, startX) : 0)
    let pEnd = me + (endX !== undefined ? frac(me, endX) : 0.5)
    if (pEnd < pStart) [pStart, pEnd] = [pEnd, pStart]
    if (pEnd < range.start || pStart >= range.end) return []

    const headRel = endEv ? (endEv.topY + endEv.bottomY) / 2 - staveY : undefined
    const startRel = startX !== undefined && placed ? placed.y - staveY : undefined
    const aboveRel = input.topLineY - 26 - staveY
    const yStart = ann.lineType === 'gliss' ? startRel ?? headRel ?? aboveRel : startRel ?? aboveRel
    const yEnd = ann.lineType === 'gliss' ? headRel ?? yStart : yStart

    const startHere = Math.floor(pStart) >= range.start
    const endHere = Math.floor(pEnd) < range.end
    const x1 = startHere && startX !== undefined ? startX : surface.startX
    const x2 = endHere && endX !== undefined ? endX : surface.endX
    const span = Math.max(1e-6, pEnd - pStart)
    const t0 = startHere ? 0 : (range.start - pStart) / span
    const t1 = endHere ? 1 : (range.end - pStart) / span
    const yAt = (t: number) => staveY + yStart + (yEnd - yStart) * t
    return [{
      ann, x: x1, y: yAt(t0), x2, y2: yAt(t1),
      segment: startHere && endHere ? undefined : { t0, t1, continuesBefore: !startHere, continuesAfter: !endHere },
    }]
  }
}

/**
 * Where a Bravura glyph's INK centre sits relative to its anchor, per px of font size. Bravura's
 * glyphs are not centred on their em box — a dynamic's ink sits ~0.15em above it, a segno ~0.37em —
 * so enlarging a glyph about its anchor also moves its ink, and the editor (a centred HTML span)
 * and print (SVG `dominant-baseline: central`) put the baseline in slightly different places:
 *   rx  — ink centre from the advance centre (both renderers centre the advance);
 *   ryHtml — from the centre of an HTML line box (line-height 1): baseline at (fontAscent − fontDescent)/2;
 *   rySvg  — from SVG's central baseline: baseline at (emAscent − emDescent)/2.
 * Print places each glyph so its ink lands exactly where the editor's does.
 */
const inkCache = new Map<string, { rx: number; ryHtml: number; rySvg: number }>()
let inkCtx: CanvasRenderingContext2D | null | undefined
function inkCentre(glyph: string): { rx: number; ryHtml: number; rySvg: number } {
  const hit = inkCache.get(glyph)
  if (hit) return hit
  let out = { rx: 0, ryHtml: 0, rySvg: 0 }
  try {
    if (inkCtx === undefined) inkCtx = document.createElement('canvas').getContext('2d')
    if (inkCtx) {
      inkCtx.font = '100px Bravura'
      const m = inkCtx.measureText(glyph)
      const inkMid = (m.actualBoundingBoxDescent - m.actualBoundingBoxAscent) / 2
      const rx = ((m.actualBoundingBoxRight - m.actualBoundingBoxLeft) / 2 - m.width / 2) / 100
      const ryHtml = ((m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2 + inkMid) / 100
      const em = m.emHeightAscent !== undefined && m.emHeightDescent !== undefined
        ? (m.emHeightAscent - m.emHeightDescent) / 2
        : (m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2
      const rySvg = (em + inkMid) / 100
      const fin = (v: number) => (Number.isFinite(v) ? v : 0)
      out = { rx: fin(rx), ryHtml: fin(ryHtml), rySvg: fin(rySvg) }
    }
  } catch { /* no canvas: leave the glyph on its anchor */ }
  inkCache.set(glyph, out)
  return out
}

/** Glyph font size: AnnotationsLayer's 30px, at the print glyph scale (matches the notes). */
const glyphSize = (scale: number | undefined) => EDITOR_GLYPH_PX * (scale ?? 1) * PRINT_GLYPH_SCALE
/** A repeat sign is sized to the staff, not to the notes: it stays exactly staff height in print. */
const markGlyphSize = (ann: GlyphAnnotation) => (isBarGlyph(ann) ? EDITOR_GLYPH_PX * (ann.scale ?? 1) : glyphSize(ann.scale))

/** Measure-number box, at print text scale. */
const BOX = { h: 18 * PRINT_TEXT_SCALE, font: 13 * PRINT_TEXT_SCALE, perChar: 8 * PRINT_TEXT_SCALE, pad: 8 * PRINT_TEXT_SCALE }
const boxWidth = (label: string) => Math.max(16 * PRINT_TEXT_SCALE, label.length * BOX.perChar + BOX.pad)

/** Ink bounds of a placed mark (virtual px), at print sizes. */
export function markBounds(m: PlacedMark): Rect {
  const { ann } = m
  if (ann.kind === 'line') {
    const x2 = m.x2 ?? m.x
    const y2 = m.y2 ?? m.y
    const pad = 8 + (ann.lineType.startsWith('ottava') || ann.lineType.startsWith('ending') ? 14 * PRINT_GLYPH_SCALE : 0)
    return { x: Math.min(m.x, x2) - pad, y: Math.min(m.y, y2) - pad, w: Math.abs(x2 - m.x) + pad * 2, h: Math.abs(y2 - m.y) + pad * 2 }
  }
  if (isBarGlyph(ann)) return barGlyphBounds(ann, m.x, m.y)
  if (ann.kind === 'glyph') {
    const fs = markGlyphSize(ann)
    const w = Math.max(16, fs * Math.max(1, ann.glyph.length) * 0.62) * (ann.scaleX ?? 1)
    const h = fs * (ann.scaleY ?? 1)
    return { x: m.x - w / 2, y: m.y - h / 2, w, h }
  }
  if (ann.kind === 'measureNumber') {
    const w = boxWidth(String(m.number ?? '?'))
    return { x: m.x - w / 2, y: m.y - BOX.h / 2, w, h: BOX.h }
  }
  const fs = ann.style.fontSize * PRINT_TEXT_SCALE
  const w = Math.max(20, (ann.text.length || 1) * fs * 0.6)
  const h = fs * 1.3
  return { x: m.x - w / 2, y: m.y - h / 2, w, h }
}

function el(doc: Document, name: string, attrs: Record<string, string | number>, text?: string): SVGElement {
  const node = doc.createElementNS(SVG_NS, name)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  if (text !== undefined) node.textContent = text
  return node
}

/** Append one placed mark to `parent` as SVG. */
export function drawMark(parent: Element, m: PlacedMark): void {
  const doc = parent.ownerDocument
  const { ann } = m
  const g = el(doc, 'g', { class: 'aria-mark', fill: INK, stroke: 'none' })

  if (ann.kind === 'glyph') {
    const fs = markGlyphSize(ann)
    const sx = ann.scaleX ?? 1
    const sy = ann.scaleY ?? 1
    // Keep the ink centre where the editor's (smaller, HTML) glyph has it — see `inkCentre`.
    const ink = inkCentre(ann.glyph)
    const editorFs = EDITOR_GLYPH_PX * (ann.scale ?? 1)
    const x = m.x + ink.rx * (editorFs - fs) * sx
    const y = m.y + (ink.ryHtml * editorFs - ink.rySvg * fs) * sy
    const attrs: Record<string, string | number> = {
      x, y, 'font-family': 'Bravura', 'font-size': fs,
      'text-anchor': 'middle', 'dominant-baseline': 'central',
    }
    if (sx !== 1 || sy !== 1) {
      attrs.transform = `translate(${m.x} ${m.y}) scale(${sx} ${sy}) translate(${-m.x} ${-m.y})`
    }
    g.appendChild(el(doc, 'text', attrs, ann.glyph))
  } else if (ann.kind === 'text') {
    const s = ann.style
    g.appendChild(el(doc, 'text', {
      x: m.x, y: m.y, 'font-family': s.fontFamily, 'font-size': s.fontSize * PRINT_TEXT_SCALE,
      'font-weight': s.bold ? 700 : 400, 'font-style': s.italic ? 'italic' : 'normal',
      'text-anchor': 'middle', 'dominant-baseline': 'central',
    }, ann.text))
  } else if (ann.kind === 'measureNumber') {
    const label = String(m.number ?? '?')
    const w = boxWidth(label)
    g.appendChild(el(doc, 'rect', { x: m.x - w / 2, y: m.y - BOX.h / 2, width: w, height: BOX.h, rx: 2, fill: 'none', stroke: INK, 'stroke-width': 1 }))
    g.appendChild(el(doc, 'text', {
      x: m.x, y: m.y, 'font-family': 'serif', 'font-size': BOX.font, 'font-weight': 700,
      'text-anchor': 'middle', 'dominant-baseline': 'central',
    }, label))
  } else {
    const shape = buildLineShape(ann.lineType, m.x, m.y, m.x2 ?? m.x, m.y2 ?? m.y, {
      glyphScale: PRINT_GLYPH_SCALE,
      textScale: PRINT_TEXT_SCALE,
      segment: m.segment,
      opening: ann.opening,
    })
    for (const p of shape.paths) {
      const attrs: Record<string, string | number> = {
        d: p.d, fill: 'none', stroke: INK, 'stroke-width': p.width ?? 1.4,
        'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      }
      if (p.dashed) attrs['stroke-dasharray'] = '5 4'
      g.appendChild(el(doc, 'path', attrs))
    }
    for (const t of shape.glyphs ?? []) {
      g.appendChild(el(doc, 'text', { x: t.x, y: t.y, 'font-family': 'Bravura', 'font-size': t.size }, t.text))
    }
    for (const t of shape.texts ?? []) {
      g.appendChild(el(doc, 'text', { x: t.x, y: t.y, 'font-size': t.size, 'font-style': t.italic ? 'italic' : 'normal' }, t.text))
    }
  }
  parent.appendChild(g)
}
