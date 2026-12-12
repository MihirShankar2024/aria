import type { Annotation, GlyphAnnotation } from '../../types/score'
import { LINE_SPACING } from '../vexflow/hitTest'

/**
 * Bar glyphs — the repeat signs. They belong on a barline and span the staff, so instead of
 * keeping the px position they were dropped at, they are SNAPPED at render time: x from the
 * barline of their measure (begin → left barline, end → right barline), y centred on the staff.
 * Doing it at render time keeps them on the barline in scroll view, page view and print, which
 * lay the same measure out at different widths.
 *
 * Positions follow AnnotationsLayer's glyph box: (x, y) is the centre of a line-height-1 span
 * holding the glyph, scaled about that centre.
 */

/** Editor glyph font size before `scale` (AnnotationsLayer / print EDITOR_GLYPH_PX). */
export const GLYPH_PX = 30

/** Staff height in editor px — four staff spaces. */
export const STAFF_HEIGHT = 4 * LINE_SPACING

/** Catalog `scale` that makes a repeat sign exactly the staff height (its ink is 1 em tall). */
export const BAR_GLYPH_SCALE = STAFF_HEIGHT / GLYPH_PX

/**
 * Bravura ink of repeatLeft / repeatRight, in em, relative to the span centre (measured in Chrome:
 * advance 0.343em, ink 0..0.366em right of the origin, baseline to 1em above it). Bravura's font
 * box is symmetric (ascent = descent), so a line-height-1 span puts the baseline at its centre and
 * the ink sits entirely above it.
 */
const INK: Record<string, { left: number; right: number }> = {
  'sym.repeatBegin': { left: -0.172, right: 0.194 },
  'sym.repeatEnd': { left: -0.171, right: 0.196 },
}

/** Gap (px) kept between a begin repeat and the first note when the bar opens with a clef/signature. */
const NOTE_GAP = 4
/** Note start this far (px) past the barline means the bar opens with a clef/key/time signature. */
const MODIFIER_THRESHOLD = 16

/**
 * Room (px) the layout adds after a measure's signatures when it opens with a begin repeat: the
 * staff-height glyph's ink plus a small gap either side.
 */
export const BEGIN_REPEAT_ROOM = Math.ceil((INK['sym.repeatBegin'].right - INK['sym.repeatBegin'].left) * STAFF_HEIGHT) + 2 * NOTE_GAP + 2

/** A repeat sign. Typed by its symbolId so a failed check still leaves ordinary glyphs. */
export type BarGlyph = GlyphAnnotation & { symbolId: 'sym.repeatBegin' | 'sym.repeatEnd' }

export function isBarGlyph(ann: Annotation): ann is BarGlyph {
  return ann.kind === 'glyph' && ann.symbolId in INK
}

const fontPx = (ann: GlyphAnnotation) => GLYPH_PX * (ann.scale ?? 1)

/** The measure geometry a bar glyph snaps to. */
export interface BarEdges {
  left: number       // left barline x
  right: number      // right barline x
  noteStart: number  // where the notes begin (after any clef/key/time signature)
}

/** Span-centre x of a bar glyph on its measure. */
export function barGlyphX(ann: GlyphAnnotation, edges: BarEdges): number {
  const ink = INK[ann.symbolId]
  const w = fontPx(ann) * (ann.scaleX ?? 1)
  if (ann.symbolId === 'sym.repeatEnd') return edges.right - ink.right * w
  // A begin repeat replaces the left barline — unless the bar opens with a clef or signature,
  // where it goes after them, just before the first note.
  if (edges.noteStart - edges.left > MODIFIER_THRESHOLD) return edges.noteStart - NOTE_GAP - ink.right * w
  return edges.left - ink.left * w
}

/** Span-centre y of a bar glyph: its ink centred on the staff whose top line is `topLineY`. */
export function barGlyphY(ann: GlyphAnnotation, topLineY: number): number {
  return topLineY + STAFF_HEIGHT / 2 + 0.5 * fontPx(ann) * (ann.scaleY ?? 1)
}

/** Ink box of a bar glyph drawn at span centre (x, y) — for hit-testing and highlights. */
export function barGlyphBounds(ann: GlyphAnnotation, x: number, y: number): { x: number; y: number; w: number; h: number } {
  const ink = INK[ann.symbolId]
  const w = fontPx(ann) * (ann.scaleX ?? 1)
  const h = fontPx(ann) * (ann.scaleY ?? 1)
  return { x: x + ink.left * w, y: y - h, w: (ink.right - ink.left) * w, h }
}

/**
 * Whole-part measure index a repeat sign dropped at absolute `x` belongs to: the barline nearest
 * `x` decides, and a begin repeat takes the bar starting there, an end repeat the bar ending there.
 */
export function nearestBarIndex(
  symbolId: string,
  x: number,
  s: { measureAtX(x: number): number; leftX(gi: number): number; rightX(gi: number): number },
): number {
  const gi = s.measureAtX(x)
  const nearRight = x - s.leftX(gi) > s.rightX(gi) - x
  if (symbolId === 'sym.repeatBegin') return nearRight ? gi + 1 : gi
  return nearRight ? gi : gi - 1
}
