import type { Annotation, AnnotationAnchor } from '../../types/score'
import type { CatalogEntry } from '../../lib/annotations/catalog'
import { HAIRPIN_MIN_OPENING, clampHairpinOpening, defaultLineEnd } from '../../lib/annotations/lineShapes'
import { endAtFromX, type MarkSurface } from '../../lib/annotations/beatAnchor'
import { isBarGlyph, nearestBarIndex } from '../../lib/annotations/barGlyph'

/**
 * Build a concrete Annotation from a chosen catalog entry at a measure-anchored position.
 * Glyph/text marks land at the click; line marks get a sensible default span/angle (see
 * `defaultLineEnd`) the user then stretches. Returns the new annotation and, for text marks,
 * signals it should mount in edit mode.
 */
export function buildAnnotation(
  entry: CatalogEntry,
  measureId: string,
  dx: number,
  dy: number,
  /** The rhythmic position of dx in the layout it was placed in (see BeatAt). */
  at?: AnnotationAnchor['at'],
): { annotation: Annotation; edit: boolean } {
  const id = crypto.randomUUID()
  const anchor: AnnotationAnchor = { measureId, dx, dy, ...(at ? { at } : {}) }

  if (entry.spawn === 'line' && entry.lineType) {
    const { endDX, endDY } = defaultLineEnd(entry.lineType, dx, dy)
    return {
      annotation: { id, kind: 'line', lineType: entry.lineType, anchor, endDX, endDY },
      edit: false,
    }
  }
  if (entry.spawn === 'measureNumber') {
    return { annotation: { id, kind: 'measureNumber', anchor }, edit: false }
  }
  if (entry.spawn === 'text') {
    return {
      annotation: {
        id, kind: 'text', text: entry.text ?? 'text', anchor, symbolId: entry.symbolId,
        style: entry.textStyle ?? { fontFamily: 'serif', fontSize: 16, bold: false, italic: false },
      },
      edit: true,
    }
  }
  // glyph
  return {
    annotation: { id, kind: 'glyph', glyph: entry.glyph ?? '', symbolId: entry.symbolId, anchor, scale: entry.scale },
    edit: false,
  }
}

// ── adjust-while-placing ────────────────────────────────────────────────────────────────────────

/**
 * How a mark is sized while it is being placed (press → drag → release):
 * - box:        hairpins — drag a box corner to corner: width = length, height = mouth opening.
 * - horizontal: trill extension, 8va/8vb, pedal bracket — press = start, release = end, level.
 * - bars:       endings — snap to whole measures, press bar → release bar (a click = one bar).
 * - free:       glissando — press = start, release = end, any angle.
 * - vertical:   arpeggio — press at the top note, release at the bottom.
 * Marks without a gesture are placed with a click.
 */
export type SpawnGesture = 'box' | 'horizontal' | 'bars' | 'free' | 'vertical'

export function spawnGesture(entry: CatalogEntry): SpawnGesture | null {
  if (entry.spawn === 'line') {
    switch (entry.lineType) {
      case 'cresc': case 'decresc': return 'box'
      case 'ending1': case 'ending2': return 'bars'
      case 'gliss': return 'free'
      case 'trillExt': case 'ottava8va': case 'ottava8vb': case 'pedalBracket': return 'horizontal'
      default: return null
    }
  }
  if (entry.symbolId === 'orn.arpeggio') return 'vertical'
  return null
}

export interface Pt { x: number; y: number }

/** Shortest line a drag can make, px — a near-vertical box drag still gives a visible hairpin. */
const MIN_LINE = 16
/** Arpeggiato ink, in em above the baseline (measured in Chrome): 0.009 → 1.367. */
const ARP_INK_BOTTOM = 0.009
const ARP_INK_TOP = 1.367
const GLYPH_PX = 30

/**
 * The mark a drag from `a` to `b` (absolute canvas px) places, anchored on `surface` (beat anchors
 * included, so it lands right in every layout). `staveY` is the staff the drag started on. Pure.
 */
export function annotationFromDrag(
  entry: CatalogEntry,
  a: Pt,
  b: Pt,
  surface: MarkSurface,
  staveY: number,
  id: string = crypto.randomUUID(),
): Annotation | null {
  const gesture = spawnGesture(entry)
  if (!gesture) return null

  if (gesture === 'vertical') {
    const gi = surface.measureAtX(a.x)
    const measureId = surface.idAt(gi)
    if (!measureId) return null
    const fs = GLYPH_PX * (entry.scale ?? 1)
    const top = Math.min(a.y, b.y)
    const bottom = Math.max(a.y, b.y)
    const scaleY = Math.max(0.4, (bottom - top) / ((ARP_INK_TOP - ARP_INK_BOTTOM) * fs))
    const y = bottom + ARP_INK_BOTTOM * fs * scaleY   // span centre = baseline; ink sits above it
    return {
      id, kind: 'glyph', glyph: entry.glyph ?? '', symbolId: entry.symbolId, scale: entry.scale, scaleX: 1, scaleY,
      anchor: { measureId, dx: a.x - surface.leftX(gi), dy: y - staveY, at: surface.atX(gi, a.x) },
    }
  }

  if (!entry.lineType) return null
  let x1: number, y1: number, x2: number, y2: number
  let opening: number | undefined
  if (gesture === 'bars') {
    x1 = surface.leftX(surface.measureAtX(Math.min(a.x, b.x)))
    x2 = surface.rightX(surface.measureAtX(Math.max(a.x, b.x)))
    y1 = y2 = a.y
  } else if (gesture === 'free') {
    // A glissando always reads left → right.
    const [p, q] = a.x <= b.x ? [a, b] : [b, a]
    x1 = p.x; y1 = p.y; x2 = q.x; y2 = q.y
    if (x2 - x1 < MIN_LINE && Math.abs(y2 - y1) < MIN_LINE) x2 = x1 + MIN_LINE
  } else {
    x1 = Math.min(a.x, b.x)
    x2 = Math.max(x1 + MIN_LINE, Math.max(a.x, b.x))
    if (gesture === 'box') {
      y1 = y2 = (a.y + b.y) / 2
      // A level drag (no real box height) sets just the length and keeps the standard opening.
      const h = Math.abs(b.y - a.y)
      opening = h < HAIRPIN_MIN_OPENING ? undefined : clampHairpinOpening(h)
    } else {
      y1 = y2 = a.y
    }
  }

  const gi = surface.measureAtX(x1)
  const measureId = surface.idAt(gi)
  if (!measureId) return null
  const left = surface.leftX(gi)
  return {
    id, kind: 'line', lineType: entry.lineType,
    anchor: { measureId, dx: x1 - left, dy: y1 - staveY, at: surface.atX(gi, x1) },
    endDX: x2 - left, endDY: y2 - staveY, endAt: endAtFromX(surface, gi, x2),
    ...(opening !== undefined ? { opening } : {}),
  }
}

/**
 * A clicked repeat sign moves onto the measure of the barline nearest the click (its x and y are
 * then snapped at render time — see barGlyph). Other marks are returned unchanged.
 */
export function snapBarGlyph(annotation: Annotation, x: number, surface: MarkSurface | undefined): Annotation {
  if (!isBarGlyph(annotation) || !surface) return annotation
  const measureId = surface.idAt(nearestBarIndex(annotation.symbolId, x, surface))
  return measureId ? { ...annotation, anchor: { measureId, dx: 0, dy: 0 } } : annotation
}
