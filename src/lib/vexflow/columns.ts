/**
 * System-wide rhythmic columns — the horizontal layout engine.
 *
 * Notes sounding at the same beat must sit at the same x in EVERY part, and in both staves of a
 * grand staff. That cannot come from VexFlow's Formatter, which assigns x from tick contexts built
 * only out of the voices it was handed: one Formatter per staff means one coordinate system per
 * staff, and they have no reason to agree.
 *
 * So the layout unit here is the SYSTEM, not the part, and the atomic horizontal unit is a
 * time-keyed COLUMN shared by every staff — the model every mature engraver uses (MuseScore's
 * Segments, LilyPond's Spacing_spanner after Gourlay 1987, Finale's beat chart, Verovio's
 * Alignments). A column is built from the UNION of onsets across all parts and voices, so a triplet
 * meeting straight eighths needs no common grid: 1/3 is simply another entry in the sorted list.
 *
 * Widths follow Gourlay's spring-and-rod model. Each column gets a SPRING whose natural width is a
 * sublinear function of the time until the next column (`gap ** SPACING_EXPONENT`) — engravers give
 * a half note roughly twice a sixteenth's space, not eight times, which is why this is not simple
 * time-proportional spacing. Each column also gets a ROD: a hard minimum from real glyph extents
 * (accidentals, displaced noteheads, dots) that the spring may never compress below. One width is
 * then distributed across the whole measure, so all staves stretch identically.
 *
 * This module is deliberately DOM-free and takes only plain numbers and Rationals, so the spacing
 * maths is unit-testable without a browser. Harvesting the glyph extents (which does need VexFlow)
 * stays in renderer.ts.
 */
import { type Rational, sub, toFloat, cmp, key } from '../rational'

/**
 * Sublinear spacing curve. 1.0 would be pure time-proportional spacing, which wastes space on long
 * notes and crushes short ones; 0.6 is in the range classical engraving practice uses. The single
 * knob for how "even" the score looks.
 */
export const SPACING_EXPONENT = 0.6

/** Minimum clear gap (px) between one column's right edge and the next column's left glyphs. */
export const ACC_GAP = 8

/**
 * One part's contribution at one onset: how far its glyphs reach left of the notehead anchor
 * (accidentals, displaced heads) and right of it (head, dots, displaced heads).
 */
export interface ColumnExtent {
  onset: Rational
  accLeft: number
  rightExt: number
}

/** A resolved column: an exact sounded onset and its x offset from the shared note-start. */
export interface Column {
  onset: Rational
  dx: number
}

export interface MeasureColumns {
  columns: Column[]
  capacity: Rational
  /** Collision floor for the note area — the narrowest this measure may be drawn. */
  minWidth: number
  /** x offset of the earliest column, reserving room for its leading accidentals. */
  leftPad: number
}

export const EMPTY_COLUMNS: MeasureColumns = Object.freeze({
  columns: [],
  capacity: { num: 0, den: 1 },
  minWidth: 0,
  leftPad: 0,
})

interface MergedColumn {
  onset: Rational
  accLeft: number
  rightExt: number
}

/**
 * Merge every part's extents into one sorted column list, taking the widest glyph reach at each
 * onset. Two parts sounding the same beat share a column, so the column must clear whichever of
 * them has the fatter accidental.
 */
function mergeExtents(perPartExtents: ColumnExtent[][]): MergedColumn[] {
  const byKey = new Map<string, MergedColumn>()
  for (const extents of perPartExtents) {
    for (const e of extents) {
      const k = key(e.onset)
      const existing = byKey.get(k)
      if (existing) {
        existing.accLeft = Math.max(existing.accLeft, e.accLeft)
        existing.rightExt = Math.max(existing.rightExt, e.rightExt)
      } else {
        byKey.set(k, { onset: e.onset, accLeft: e.accLeft, rightExt: e.rightExt })
      }
    }
  }
  return [...byKey.values()].sort((a, b) => cmp(a.onset, b.onset))
}

/**
 * Per-column rod: the hard minimum distance to the NEXT column. The final entry is the trailing
 * allowance for the last column's own glyphs, so the sum plus `leftPad` is the width at which
 * nothing overlaps.
 */
function rods(merged: MergedColumn[]): number[] {
  return merged.map((c, i) =>
    i === merged.length - 1 ? c.rightExt : c.rightExt + ACC_GAP + merged[i + 1].accLeft,
  )
}

/** Natural spring widths: sublinear in the sounded time until the next column. */
function springs(merged: MergedColumn[], capacity: Rational): number[] {
  return merged.map((c, i) => {
    const next = i === merged.length - 1 ? capacity : merged[i + 1].onset
    const gap = Math.max(toFloat(sub(next, c.onset)), 0)
    return gap > 0 ? gap ** SPACING_EXPONENT : 0
  })
}

/**
 * Distribute `usable` px across the springs, honouring the rods.
 *
 * Classic spring-and-rod solve: allocate proportionally, pin any column whose share falls under its
 * rod, then redistribute the remaining width among the columns still free. Pinning only ever adds
 * to the pinned set, so this converges in at most `n` passes; four is ample in practice and bounds
 * the work on pathological input.
 */
function solve(spring: number[], rod: number[], usable: number): number[] {
  const n = spring.length
  const pinned = new Array<boolean>(n).fill(false)
  let widths = new Array<number>(n).fill(0)

  for (let pass = 0; pass < 4; pass++) {
    const pinnedTotal = rod.reduce((sum, r, i) => (pinned[i] ? sum + r : sum), 0)
    const freeSpring = spring.reduce((sum, s, i) => (pinned[i] ? sum : sum + s), 0)
    const freeSpace = Math.max(usable - pinnedTotal, 0)

    widths = spring.map((s, i) => {
      if (pinned[i]) return rod[i]
      // With no spring tension left (a zero-length final gap, say) the rod alone decides.
      return freeSpring > 0 ? (freeSpace * s) / freeSpring : rod[i]
    })

    let changed = false
    for (let i = 0; i < n; i++) {
      if (!pinned[i] && widths[i] < rod[i]) {
        pinned[i] = true
        changed = true
      }
    }
    if (!changed) break
  }

  // Final guarantee: no column narrower than its rod, whatever the solver converged to. When the
  // note area is genuinely too tight the measure overflows rather than letting glyphs collide —
  // but `minWidth` is fed back into the width pipeline precisely so that never happens.
  return widths.map((w, i) => Math.max(w, rod[i]))
}

/**
 * Build the shared column table for one measure from every part's glyph extents.
 *
 * `noteAreaWidth` is the space between the shared note-start and the end of the note area. Pass
 * `minWidthOf(...)` (or larger) to guarantee no overlap; the width pipeline sizes measures from
 * exactly that value.
 */
export function buildColumns(
  perPartExtents: ColumnExtent[][],
  capacity: Rational,
  noteAreaWidth: number,
): MeasureColumns {
  const merged = mergeExtents(perPartExtents)
  if (merged.length === 0 || capacity.num <= 0) return EMPTY_COLUMNS

  const leftPad = merged[0].accLeft
  const rod = rods(merged)
  const minWidth = leftPad + rod.reduce((a, b) => a + b, 0)
  const widths = solve(springs(merged, capacity), rod, Math.max(noteAreaWidth - leftPad, 0))

  const columns: Column[] = []
  let dx = leftPad
  for (let i = 0; i < merged.length; i++) {
    columns.push({ onset: merged[i].onset, dx })
    dx += widths[i]
  }
  return { columns, capacity, minWidth, leftPad }
}

/**
 * Collision floor for a measure, without solving positions. The width pipeline needs this before it
 * knows how wide the measure will be, so it is computed on its own.
 *
 * This replaces the old `accidentalAwareMinWidth`, which summed every note's extent in
 * voice-1-then-voice-2 order as if the voices were sequential — a real over-estimate whenever two
 * voices share an onset, since those notes stack in one column rather than queueing up.
 */
export function minWidthOf(perPartExtents: ColumnExtent[][]): number {
  const merged = mergeExtents(perPartExtents)
  if (merged.length === 0) return 0
  return merged[0].accLeft + rods(merged).reduce((a, b) => a + b, 0)
}

/**
 * Total natural spring length of a measure, in quarter-note units: a bar of four quarters is 4, a
 * whole note ≈ 2.3, eight eighths ≈ 5.3. It is the same sublinear curve the solver distributes
 * width by, so a measure sized from it gives every note the room its duration "wants" — the basis
 * of duration-driven spacing (MuseScore, LilyPond) as opposed to sizing from collisions alone.
 */
export function springSum(perPartExtents: ColumnExtent[][], capacity: Rational): number {
  const merged = mergeExtents(perPartExtents)
  return springs(merged, capacity).reduce((a, b) => a + b, 0)
}

/** Look up a column's x offset by exact onset. */
export function columnIndex(columns: Column[]): Map<string, number> {
  const idx = new Map<string, number>()
  columns.forEach((c, i) => idx.set(key(c.onset), i))
  return idx
}
