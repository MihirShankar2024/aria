/**
 * Vertical pagination: which systems go on which page, and at what height.
 *
 * Pure arithmetic over each system's vertical footprint, so the page rules are unit-testable
 * without rendering. The rules are MuseScore's defaults:
 *  - a page's first system sits `staffUpperBorder` below the margin (page 1: below the title frame,
 *    plus `frameSystemDistance`), further if its ink reaches higher;
 *  - systems are `minSystemDistance` apart (bottom line → top line), further if their ink needs it;
 *  - a system never splits across pages, and the last one keeps `staffLowerBorder` above the margin;
 *  - full pages spread the leftover height between systems (capped at `maxSystemDistance`), the
 *    final page stays top-aligned.
 */
import { PRINT_STYLE, sp } from './profile'

/** One system's vertical footprint, virtual px. */
export interface SystemBox {
  /** Ink above the first staff's top line. */
  above: number
  /** First staff's top line → last staff's bottom line. */
  block: number
  /** Ink below the last staff's bottom line. */
  below: number
}

export interface PagePlanOptions {
  pageHeight: number
  margin: number
  /** Height reserved at the top of page 1 for the title, 0 for none. */
  titleBlock: number
}

export interface PlacedSystem {
  /** Index into the input systems. */
  index: number
  /** Page y of the system's first top line. */
  topLineY: number
}

export interface PagePlan {
  systems: PlacedSystem[]
}

const clear = () => sp(PRINT_STYLE.inkClearance)

/** Distance from the previous system's bottom line to the next one's top line. */
export function systemGap(prev: SystemBox, next: SystemBox): number {
  return Math.max(sp(PRINT_STYLE.minSystemDistance), prev.below + next.above + clear())
}

export function planPages(systems: SystemBox[], o: PagePlanOptions): PagePlan[] {
  const bottomLimit = o.pageHeight - o.margin
  interface Slot { index: number; topLine: number }
  const pages: Slot[][] = []

  const firstTopLine = (pageIndex: number, box: SystemBox): number => {
    if (pageIndex === 0 && o.titleBlock > 0) {
      return o.margin + o.titleBlock + Math.max(sp(PRINT_STYLE.frameSystemDistance), box.above + clear())
    }
    return o.margin + Math.max(sp(PRINT_STYLE.staffUpperBorder), box.above + clear())
  }
  const fits = (topLine: number, box: SystemBox) =>
    topLine + box.block + Math.max(sp(PRINT_STYLE.staffLowerBorder), box.below + clear()) <= bottomLimit

  let page: Slot[] = []
  let prev: { box: SystemBox; topLine: number } | null = null

  systems.forEach((box, index) => {
    if (prev) {
      const topLine = prev.topLine + prev.box.block + systemGap(prev.box, box)
      if (fits(topLine, box)) {
        page.push({ index, topLine })
        prev = { box, topLine }
        return
      }
      pages.push(page)
      page = []
    }
    // First system of a page. If even it overflows (a huge system) it still goes here, alone.
    const topLine = firstTopLine(pages.length, box)
    page.push({ index, topLine })
    prev = { box, topLine }
  })
  if (page.length > 0 || pages.length === 0) pages.push(page)

  // Spread full pages: hand the leftover height to the gaps between systems, up to the maximum
  // system distance. The last page is left top-aligned, as MuseScore does.
  for (let p = 0; p < pages.length - 1; p++) {
    const placed = pages[p]
    if (placed.length < 2) continue
    const last = placed[placed.length - 1]
    const lastBox = systems[last.index]
    const used = last.topLine + lastBox.block + Math.max(sp(PRINT_STYLE.staffLowerBorder), lastBox.below + clear())
    const leftover = bottomLimit - used
    if (leftover <= 0) continue
    let shift = 0
    for (let i = 1; i < placed.length; i++) {
      const a = systems[placed[i - 1].index]
      const b = systems[placed[i].index]
      const gap = systemGap(a, b)
      const add = Math.min(leftover / (placed.length - 1), Math.max(0, sp(PRINT_STYLE.maxSystemDistance) - gap))
      shift += add
      placed[i].topLine += shift
    }
  }

  return pages.map(pg => ({ systems: pg.map(s => ({ index: s.index, topLineY: s.topLine })) }))
}
