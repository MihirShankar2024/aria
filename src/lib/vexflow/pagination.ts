/**
 * Page layout — breaking the score into SYSTEMS.
 *
 * Scroll mode engraves the whole piece as one endless system (see `buildSystemLayout`). Page mode
 * asks the opposite question: given a fixed page width, how many measures fit on one line? This
 * module answers it, then hands back one justified `SystemLayout` per page.
 *
 * The break decision cannot be made from measure widths alone, because a system is not the sum of
 * its parts: its first bar re-states clef, key and time, so moving a measure to the head of a system
 * makes it wider. Rather than model that cost, we ESTIMATE the break from the unjustified
 * whole-score widths and then VERIFY it by actually building the candidate system — the estimate
 * only has to be close, and the verify step is what's authoritative.
 *
 * Justification comes last: `buildSystemLayout`'s `targetWidth` stretches the note areas (never the
 * signatures, never past a collision floor) so the closing barline lands on the page edge.
 */
import { buildSystemLayout, sliceStaffSpec, type MeasureRange, type SpacingProfile, type StaffSpec, type SystemLayout } from './renderer'

/** One page: the measures it holds, and the justified layout every staff on it shares. */
export interface PagedSystem extends MeasureRange {
  layout: SystemLayout
}

/**
 * A final system that is barely filled looks broken when stretched to the page edge — the classic
 * "last line of a paragraph" problem. Below this fill ratio it keeps its natural width.
 */
export const LAST_SYSTEM_JUSTIFY_THRESHOLD = 0.6

/** Guard against pathological re-probing; the estimate is never off by more than a bar or two. */
const MAX_ADJUST_STEPS = 8

const measureCountOf = (staves: StaffSpec[]): number =>
  staves.reduce((mx, st) => Math.max(mx, st.measures.length), 0)

export interface PaginateOptions {
  /** Horizontal density; omitted = the editor's. */
  spacing?: SpacingProfile
  /** Fill ratio at or above which the final system is justified; default `LAST_SYSTEM_JUSTIFY_THRESHOLD`. */
  lastSystemFill?: number
  /** Restate the time signature at every system (editor default) or only where it changes (print). */
  restateTimeSig?: boolean
}

/** Build the system holding `[start, end)`, unjustified — its natural width is the fit test. */
function probe(staves: StaffSpec[], range: MeasureRange, spacing?: SpacingProfile, restateTimeSig?: boolean): SystemLayout {
  return buildSystemLayout(staves.map(st => sliceStaffSpec(st, range, { restateTimeSig })), { spacing })
}

/**
 * Break `staves` into systems no wider than `pageWidth`, each justified to it.
 *
 * A measure too wide for the page still gets its own system and overflows — refusing to lay it out
 * would be worse than showing it.
 */
export function paginate(staves: StaffSpec[], pageWidth: number, opts: PaginateOptions = {}): PagedSystem[] {
  const { spacing, restateTimeSig } = opts
  const lastFill = opts.lastSystemFill ?? LAST_SYSTEM_JUSTIFY_THRESHOLD
  const total = measureCountOf(staves)
  if (total === 0 || pageWidth <= 0) return []

  // Unjustified whole-score widths: a good enough guess at what each measure costs. It ignores the
  // clef/key restated at a system head, so it always guesses HIGH — the adjust loop trims.
  const natural = buildSystemLayout(staves, { spacing })
  const fixedMargins = natural.totalWidth - natural.staveWidths.reduce((a, b) => a + b, 0)
  const budget = pageWidth - fixedMargins

  const systems: PagedSystem[] = []
  let start = 0

  while (start < total) {
    let end = start + 1
    for (let w = natural.staveWidths[start] ?? 0; end < total; end++) {
      const next = natural.staveWidths[end] ?? 0
      if (w + next > budget) break
      w += next
    }

    // Verify against a real build, and step until the boundary is exact: shrink while it overflows,
    // grow while the next measure still clears. Both loops are bounded; the estimate starts close.
    let layout = probe(staves, { start, end }, spacing, restateTimeSig)
    for (let i = 0; i < MAX_ADJUST_STEPS && end > start + 1 && layout.totalWidth > pageWidth; i++) {
      end--
      layout = probe(staves, { start, end }, spacing, restateTimeSig)
    }
    for (let i = 0; i < MAX_ADJUST_STEPS && end < total; i++) {
      const wider = probe(staves, { start, end: end + 1 }, spacing, restateTimeSig)
      if (wider.totalWidth > pageWidth) break
      end++
      layout = wider
    }

    // The last system keeps its natural width unless it is full enough to look deliberate.
    const isLast = end >= total
    const justify = !isLast || layout.totalWidth >= pageWidth * lastFill
    systems.push({
      start,
      end,
      layout: justify
        ? buildSystemLayout(staves.map(st => sliceStaffSpec(st, { start, end }, { restateTimeSig })), { targetWidth: pageWidth, spacing })
        : layout,
    })
    start = end
  }

  return systems
}
