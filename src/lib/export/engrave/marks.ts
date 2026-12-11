/**
 * Annotations (dynamics, ornaments, text, hairpins, …) on paper.
 *
 * The editor draws these as an HTML overlay; paper needs them inside the page SVG. Positions come
 * from the same sources the overlay uses — the auto-placement engine for AI marks, the stored
 * `dx/dy` for hand-placed ones — and the glyph/text sizing matches `AnnotationsLayer`, so a mark
 * looks the same in print as on screen, just smaller like everything else.
 *
 * One wrinkle: a hand-placed mark's `dx` is pixels from its measure's left edge IN THE EDITOR'S
 * LAYOUT, and print measures are narrower. `mapDx` re-expresses it proportionally within the note
 * area, so a dynamic under beat 3 stays under beat 3.
 */
import type { Annotation, Measure } from '../../../types/score'
import { layoutMeasureMarks, type EventGeom, type MeasureGeom, type ResolvedPlacement } from '../../annotations/placement'
import { buildLineShape } from '../../annotations/lineShapes'
import type { Rect } from '../../annotations/geometry'
import type { DrawnStaff, SystemLayout } from '../../vexflow/renderer'
import { PRINT_GLYPH_SCALE } from './profile'

const INK = '#18181b'
const SVG_NS = 'http://www.w3.org/2000/svg'

/** A mark resolved to absolute virtual px. (x, y) is the mark's centre; lines also carry an end. */
export interface PlacedMark {
  ann: Annotation
  x: number
  y: number
  x2?: number
  y2?: number
  /** For measure-number boxes: the number it shows. */
  number?: number
}

/** Where one measure sits in the editor's layout vs. the print layout. */
interface MeasureMap {
  printX: number
  printNoteStart: number
  printUsable: number
  editorNoteStart: number
  editorUsable: number
}

/** Editor-layout dx (from the measure's left edge) → print-layout dx. */
export function mapDx(dx: number, m: MeasureMap): number {
  if (dx <= m.editorNoteStart || m.editorUsable <= 0) return dx
  return m.printNoteStart + ((dx - m.editorNoteStart) * m.printUsable) / m.editorUsable
}

export interface ResolveMarksInput {
  annotations: Annotation[]
  /** This staff's measures for this system (system-local, index 0 = first measure drawn). */
  measures: Measure[]
  /** Index of `measures[0]` in the whole score — to find each measure in the editor layout. */
  firstMeasureIndex: number
  drawn: DrawnStaff
  /** VexFlow stave y this staff was drawn at — the origin of a manual mark's `dy`. */
  staveY: number
  topLineY: number
  bottomLineY: number
  /** The editor's (scroll-mode) layout of the whole score, where manual `dx` values were measured. */
  editorLayout: SystemLayout
}

export function resolveMarks(input: ResolveMarksInput): PlacedMark[] {
  const { annotations, measures, drawn, staveY, editorLayout, firstMeasureIndex } = input
  if (annotations.length === 0) return []
  const indexById = new Map(measures.map((m, i) => [m.id, i]))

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
    annotations.filter(a => indexById.has(a.anchor.measureId)),
    { staff: { topY: input.topLineY, bottomY: input.bottomLineY }, measures: measuresMap, events: eventsMap },
  )

  const out: PlacedMark[] = []
  for (const ann of annotations) {
    const i = indexById.get(ann.anchor.measureId)
    if (i === undefined) continue   // on another system
    const g = drawn.measures[i]
    if (!g) continue
    const number = ann.kind === 'measureNumber' ? measures[i].number : undefined

    const placed = ann.anchor.auto ? auto.get(ann.id) : undefined
    if (placed) {
      out.push({ ann, x: placed.x, y: placed.y, x2: placed.x2, y2: placed.y2, number })
      continue
    }

    const ei = firstMeasureIndex + i
    const map: MeasureMap = {
      printX: g.x,
      printNoteStart: g.noteStartX - g.x,
      printUsable: g.width - (g.noteStartX - g.x),
      editorNoteStart: editorLayout.noteStartOffsets[ei] ?? 0,
      editorUsable: (editorLayout.staveWidths[ei] ?? 0) - (editorLayout.noteStartOffsets[ei] ?? 0),
    }
    const x = g.x + mapDx(ann.anchor.dx, map)
    const y = staveY + ann.anchor.dy
    if (ann.kind === 'line') {
      out.push({ ann, x, y, x2: g.x + mapDx(ann.endDX, map), y2: staveY + ann.endDY })
    } else {
      out.push({ ann, x, y, number })
    }
  }
  return out
}

/**
 * Glyph font size: AnnotationsLayer's 30px, times the print glyph scale so dynamics and ornaments
 * stay in proportion with the (equally enlarged) notes.
 */
const glyphSize = (scale: number | undefined) => 30 * (scale ?? 1) * PRINT_GLYPH_SCALE

/** Ink bounds of a placed mark (virtual px) — same estimates the editor's broom uses. */
export function markBounds(m: PlacedMark): Rect {
  const { ann } = m
  if (ann.kind === 'line') {
    const x2 = m.x2 ?? m.x
    const y2 = m.y2 ?? m.y
    const pad = 8
    return { x: Math.min(m.x, x2) - pad, y: Math.min(m.y, y2) - pad, w: Math.abs(x2 - m.x) + pad * 2, h: Math.abs(y2 - m.y) + pad * 2 }
  }
  if (ann.kind === 'glyph') {
    const fs = glyphSize(ann.scale)
    const w = Math.max(16, fs * Math.max(1, ann.glyph.length) * 0.62) * (ann.scaleX ?? 1)
    const h = fs * (ann.scaleY ?? 1)
    return { x: m.x - w / 2, y: m.y - h / 2, w, h }
  }
  if (ann.kind === 'measureNumber') return { x: m.x - 12, y: m.y - 10, w: 24, h: 20 }
  const fs = ann.style.fontSize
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
    const fs = glyphSize(ann.scale)
    const sx = ann.scaleX ?? 1
    const sy = ann.scaleY ?? 1
    const attrs: Record<string, string | number> = {
      x: m.x, y: m.y, 'font-family': 'Bravura', 'font-size': fs,
      'text-anchor': 'middle', 'dominant-baseline': 'central',
    }
    if (sx !== 1 || sy !== 1) {
      attrs.transform = `translate(${m.x} ${m.y}) scale(${sx} ${sy}) translate(${-m.x} ${-m.y})`
    }
    g.appendChild(el(doc, 'text', attrs, ann.glyph))
  } else if (ann.kind === 'text') {
    const s = ann.style
    g.appendChild(el(doc, 'text', {
      x: m.x, y: m.y, 'font-family': s.fontFamily, 'font-size': s.fontSize,
      'font-weight': s.bold ? 700 : 400, 'font-style': s.italic ? 'italic' : 'normal',
      'text-anchor': 'middle', 'dominant-baseline': 'central',
    }, ann.text))
  } else if (ann.kind === 'measureNumber') {
    const label = String(m.number ?? '?')
    const w = Math.max(16, label.length * 8 + 8)
    g.appendChild(el(doc, 'rect', { x: m.x - w / 2, y: m.y - 9, width: w, height: 18, rx: 2, fill: 'none', stroke: INK, 'stroke-width': 1 }))
    g.appendChild(el(doc, 'text', {
      x: m.x, y: m.y, 'font-family': 'serif', 'font-size': 13, 'font-weight': 700,
      'text-anchor': 'middle', 'dominant-baseline': 'central',
    }, label))
  } else {
    const shape = buildLineShape(ann.lineType, m.x, m.y, m.x2 ?? m.x, m.y2 ?? m.y)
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
