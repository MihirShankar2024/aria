/**
 * Beat anchoring for hand-placed marks.
 *
 * A mark placed by hand used to be stored only as px from its measure's left edge (`anchor.dx`).
 * The same measure is drawn at different widths — scroll mode, page mode, print — and its notes are
 * not spread evenly across it, so the same px lands on a different beat in each. Engravers attach
 * marks to a rhythmic position instead (MuseScore: a segment plus an offset), and so does this:
 *
 *   BeatAt = { beat, off } — `beat` is interpolated between the measure's note columns (exact at a
 *   column, linear between two), `off` is a px remainder used only outside them (over the clef and
 *   signatures, or past the last note).
 *
 * A `MarkSurface` describes one drawn run of measures (an editor canvas or a print system) well
 * enough to turn BeatAt into x and back. Everything here is pure arithmetic over a `SystemLayout`.
 */
import type { Annotation, BeatAt, LineAnnotation, Measure } from '../../types/score'
import type { MeasureColumns } from '../vexflow/columns'
import type { SystemLayout } from '../vexflow/renderer'
import { toFloat } from '../rational'
import { annotationBounds, type Rect } from './geometry'
import { barGlyphBounds, barGlyphX, barGlyphY, isBarGlyph } from './barGlyph'
import { STAVE_TOP_OFFSET } from '../vexflow/hitTest'

/** A knot: a beat and the px (from the note start) it is drawn at. */
type Knot = { beat: number; x: number }

/**
 * The measure's knots: each column's onset at its notehead centre, then the measure's end at the
 * end of the note area. Strictly increasing in both beat and x.
 */
function knots(cols: MeasureColumns, usable: number, headOffset: number): Knot[] {
  const capacity = toFloat(cols.capacity) || 4
  const out: Knot[] = []
  for (const c of cols.columns) {
    const k = { beat: toFloat(c.onset), x: c.dx + headOffset }
    const prev = out[out.length - 1]
    if (!prev || (k.beat > prev.beat && k.x > prev.x)) out.push(k)
  }
  const end = { beat: capacity, x: Math.max(usable, (out[out.length - 1]?.x ?? 0) + 1) }
  if (!out.length) out.push({ beat: 0, x: 0 })
  if (end.beat > out[out.length - 1].beat) out.push(end)
  return out
}

/** px from the note start → BeatAt. */
export function beatAtX(cols: MeasureColumns, usable: number, headOffset: number, x: number): BeatAt {
  const k = knots(cols, usable, headOffset)
  if (x <= k[0].x) return { beat: k[0].beat, off: x - k[0].x }
  const last = k[k.length - 1]
  if (x >= last.x) return { beat: last.beat, off: x - last.x }
  for (let i = 1; i < k.length; i++) {
    if (x <= k[i].x) {
      const t = (x - k[i - 1].x) / (k[i].x - k[i - 1].x)
      return { beat: k[i - 1].beat + t * (k[i].beat - k[i - 1].beat), off: 0 }
    }
  }
  return { beat: last.beat, off: x - last.x }
}

/** BeatAt → px from the note start. */
export function xAtBeat(cols: MeasureColumns, usable: number, headOffset: number, at: BeatAt): number {
  const k = knots(cols, usable, headOffset)
  if (at.beat <= k[0].beat) return k[0].x + at.off
  const last = k[k.length - 1]
  if (at.beat >= last.beat) return last.x + at.off
  for (let i = 1; i < k.length; i++) {
    if (at.beat <= k[i].beat) {
      const t = (at.beat - k[i - 1].beat) / (k[i].beat - k[i - 1].beat)
      return k[i - 1].x + t * (k[i].x - k[i - 1].x) + at.off
    }
  }
  return last.x + at.off
}

/** One drawn run of a part's measures, and how to place marks on it. */
export interface MarkSurface {
  /** Whole-part index of a measure id. */
  indexOf(measureId: string): number | undefined
  /** Measure id at a whole-part index. */
  idAt(index: number): string | undefined
  /** Whole-part indices drawn here: [start, end). */
  start: number
  end: number
  /** Left edge of a local measure (whole-part index). */
  leftX(gi: number): number
  /** Right edge (barline) of a local measure. */
  rightX(gi: number): number
  /** Where a local measure's notes begin (after any clef / key / time signature). */
  noteStartX(gi: number): number
  /** Absolute x of `at` in a local measure. */
  xAt(gi: number, at: BeatAt): number
  /** BeatAt of absolute x in a local measure. */
  atX(gi: number, x: number): BeatAt
  /** The local measure under absolute x (clamped to this surface). */
  measureAtX(x: number): number
  /** Where this surface's music starts (first note start) and ends (last barline). */
  startX: number
  endX: number
}

/**
 * A surface over `layout`, drawn from x0, holding the part's measures `start..start+count`.
 * `layout` indexes its measures from 0 (a system's own layout), so local index = gi - start.
 */
export function surfaceFromLayout(
  partMeasures: Measure[],
  start: number,
  layout: SystemLayout,
  x0: number,
  headOffset: number,
): MarkSurface {
  const count = layout.staveWidths.length
  const left: number[] = []
  let x = x0
  for (const w of layout.staveWidths) { left.push(x); x += w }
  const ids = new Map(partMeasures.map((m, i) => [m.id, i]))
  const local = (gi: number) => Math.min(Math.max(gi - start, 0), count - 1)
  const noteStart = (li: number) => left[li] + (layout.noteStartOffsets[li] ?? 0)
  return {
    indexOf: id => ids.get(id),
    idAt: i => partMeasures[i]?.id,
    start,
    end: start + count,
    leftX: gi => left[local(gi)],
    rightX: gi => left[local(gi)] + layout.staveWidths[local(gi)],
    noteStartX: gi => noteStart(local(gi)),
    xAt: (gi, at) => {
      const li = local(gi)
      return noteStart(li) + xAtBeat(layout.columns[li], layout.usableWidths[li], headOffset, at)
    },
    atX: (gi, ax) => {
      const li = local(gi)
      return beatAtX(layout.columns[li], layout.usableWidths[li], headOffset, ax - noteStart(li))
    },
    measureAtX: ax => {
      let li = 0
      while (li < count - 1 && ax >= left[li + 1]) li++
      return start + li
    },
    startX: count ? noteStart(0) : x0,
    endX: x,
  }
}

/**
 * Fill in `at` / `endAt` for hand-placed marks that predate them, from the surface their px offsets
 * were measured on (the editor's scroll layout). Marks that already have them, and auto-placed
 * marks, are returned as they are — so the result is identity-stable when nothing needs deriving.
 */
export function deriveBeatAnchors(annotations: Annotation[], surface: MarkSurface): Annotation[] {
  let changed = false
  const out = annotations.map(ann => {
    if (ann.anchor.auto) return ann
    const ms = surface.indexOf(ann.anchor.measureId)
    if (ms === undefined) return ann
    const needsAt = !ann.anchor.at
    const needsEnd = ann.kind === 'line' && !ann.endAt
    if (!needsAt && !needsEnd) return ann
    changed = true
    const left = surface.leftX(ms)
    const next: Annotation = needsAt ? { ...ann, anchor: { ...ann.anchor, at: surface.atX(ms, left + ann.anchor.dx) } } : { ...ann }
    if (next.kind === 'line' && needsEnd) next.endAt = endAtFromX(surface, ms, left + next.endDX)
    return next
  })
  return changed ? out : annotations
}

/** The end of a line at absolute x, relative to its anchor measure `ms`. */
export function endAtFromX(surface: MarkSurface, ms: number, x: number): BeatAt & { measures: number } {
  const gi = surface.measureAtX(x)
  return { measures: gi - ms, ...surface.atX(gi, x) }
}

/** Absolute x of a hand-placed (non-line, or a line's start) mark on a surface, if drawn there. */
export function manualX(ann: Annotation, surface: MarkSurface): number | undefined {
  const gi = surface.indexOf(ann.anchor.measureId)
  if (gi === undefined || gi < surface.start || gi >= surface.end) return undefined
  if (isBarGlyph(ann)) return barGlyphX(ann, { left: surface.leftX(gi), right: surface.rightX(gi), noteStart: surface.noteStartX(gi) })
  return ann.anchor.at ? surface.xAt(gi, ann.anchor.at) : surface.leftX(gi) + ann.anchor.dx
}

/** The piece of a line mark that a surface draws, in absolute coordinates. */
export interface LinePiece {
  x1: number
  y1: number
  x2: number
  y2: number
  /** Set when the line crosses this surface's edge (see buildLineShape's `segment`). */
  segment?: { t0: number; t1: number; continuesBefore: boolean; continuesAfter: boolean }
  /** Whether the line's start / end is drawn on this surface (where drag handles belong). */
  hasStart: boolean
  hasEnd: boolean
}

/**
 * The part of a hand-placed line that falls on `surface`, or null if none. Both ends become
 * whole-part positions (measure index + fraction of the measure's beats), so the line can be cut at
 * any surface edge; `t` along it tells a hairpin how open each cut is. `y`s are staff-relative
 * (`staveY` is this surface's), so a continuation sits the same way on the next line.
 */
export function manualLinePiece(ann: LineAnnotation, surface: MarkSurface, staveY: number): LinePiece | null {
  const ms = surface.indexOf(ann.anchor.measureId)
  if (ms === undefined) return null
  const local = (gi: number) => gi >= surface.start && gi < surface.end

  // Without beat anchors (an un-derived legacy mark) both ends are px in the anchor measure.
  if (!ann.anchor.at || !ann.endAt) {
    if (!local(ms)) return null
    const left = surface.leftX(ms)
    return { x1: left + ann.anchor.dx, y1: staveY + ann.anchor.dy, x2: left + ann.endDX, y2: staveY + ann.endDY, hasStart: true, hasEnd: true }
  }

  const me = ms + ann.endAt.measures
  const y0 = staveY + ann.anchor.dy
  const yEnd = staveY + ann.endDY
  // An end drawn back to the left (a falling gliss dragged leftwards) never crosses a break the
  // other way in practice; draw it whole where both ends are visible.
  if (me < ms || (me === ms && ann.endAt.beat < ann.anchor.at.beat)) {
    if (!local(ms) || !local(me)) return null
    return { x1: surface.xAt(ms, ann.anchor.at), y1: y0, x2: surface.xAt(me, ann.endAt), y2: yEnd, hasStart: true, hasEnd: true }
  }
  // Fractions only drive the hairpin opening and the slope, so a nominal 4-beat bar is enough.
  const pos = (gi: number, at: BeatAt) => gi + Math.min(0.999, Math.max(0, at.beat / 4))
  const p0 = pos(ms, ann.anchor.at)
  const p1 = pos(me, ann.endAt)
  if (p1 < surface.start || p0 >= surface.end) return null

  const startHere = local(ms)
  const endHere = local(me)
  const span = Math.max(1e-6, p1 - p0)
  const t0 = startHere ? 0 : (surface.start - p0) / span
  const t1 = endHere ? 1 : (surface.end - p0) / span
  const yAt = (t: number) => y0 + (yEnd - y0) * t
  const x1 = startHere ? surface.xAt(ms, ann.anchor.at) : surface.startX
  const x2 = endHere ? surface.xAt(me, ann.endAt) : surface.endX
  return {
    x1, y1: yAt(t0), x2, y2: yAt(t1),
    segment: startHere && endHere ? undefined : { t0, t1, continuesBefore: !startHere, continuesAfter: !endHere },
    hasStart: startHere,
    hasEnd: endHere,
  }
}

/**
 * Hit/highlight bounds of a hand-placed mark where `surface` draws it (null if not drawn there).
 * Same box shapes as `annotationBounds`, at the resolved position rather than the raw px offset.
 */
export function markBoundsOnSurface(ann: Annotation, surface: MarkSurface, staveY: number): Rect | null {
  if (ann.kind === 'line') {
    const p = manualLinePiece(ann, surface, staveY)
    if (!p) return null
    const pad = 8
    return { x: Math.min(p.x1, p.x2) - pad, y: Math.min(p.y1, p.y2) - pad, w: Math.abs(p.x2 - p.x1) + pad * 2, h: Math.abs(p.y2 - p.y1) + pad * 2 }
  }
  const x = manualX(ann, surface)
  if (x === undefined) return null
  if (isBarGlyph(ann)) return barGlyphBounds(ann, x, barGlyphY(ann, staveY + STAVE_TOP_OFFSET))
  return annotationBounds(ann, x - ann.anchor.dx, staveY)
}

/**
 * The notehead-centre offset as actually drawn on a surface: the median, over drawn notes, of how
 * far each head's centre sits right of its rhythmic column. Probing VexFlow for this misses padding
 * it applies only in a real format pass (and that padding grows with the print glyph scale), so a
 * surface that has drawn notes measures it instead. Falls back to `fallback` with nothing to measure.
 */
export function measuredHeadOffset(
  notes: { measureIndex: number; onset?: number; headCx?: number }[],
  noteStartX: (localMeasure: number) => number | undefined,
  layout: SystemLayout,
  fallback: number,
): number {
  const samples: number[] = []
  for (const n of notes) {
    if (n.onset === undefined || n.headCx === undefined) continue
    const start = noteStartX(n.measureIndex)
    const col = layout.columns[n.measureIndex]?.columns.find(c => Math.abs(toFloat(c.onset) - n.onset!) < 1e-9)
    if (start === undefined || !col) continue
    samples.push(n.headCx - start - col.dx)
  }
  if (!samples.length) return fallback
  samples.sort((a, b) => a - b)
  return samples[Math.floor(samples.length / 2)]
}
