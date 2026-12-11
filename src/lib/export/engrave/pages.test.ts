import { describe, it, expect } from 'vitest'
import { planPages, systemGap, type SystemBox } from './pages'
import { PRINT_STYLE, sp } from './profile'

const PAGE = { pageHeight: 2000, margin: 100, titleBlock: 0 }
const box = (block = 200, above = 20, below = 20): SystemBox => ({ above, block, below })

describe('planPages', () => {
  it('keeps at least the minimum system distance, more when ink needs it', () => {
    expect(systemGap(box(), box())).toBe(sp(PRINT_STYLE.minSystemDistance))
    const tall = systemGap(box(200, 20, 150), box(200, 120, 20))
    expect(tall).toBe(150 + 120 + sp(PRINT_STYLE.inkClearance))
  })

  it('never splits a system and starts a new page when the next one does not fit', () => {
    const pages = planPages(Array.from({ length: 12 }, () => box(300)), PAGE)
    expect(pages.length).toBeGreaterThan(1)
    expect(pages.flatMap(p => p.systems.map(s => s.index))).toEqual([...Array(12).keys()])
    for (const page of pages) {
      const last = page.systems[page.systems.length - 1]
      // Bottom line plus the lower border stays inside the bottom margin.
      expect(last.topLineY + 300 + sp(PRINT_STYLE.staffLowerBorder)).toBeLessThanOrEqual(PAGE.pageHeight - PAGE.margin + 1e-6)
    }
  })

  it('places a page\'s first system below the upper border, and below the title on page 1', () => {
    const plain = planPages([box()], PAGE)[0].systems[0]
    expect(plain.topLineY).toBe(PAGE.margin + sp(PRINT_STYLE.staffUpperBorder))
    const titled = planPages([box()], { ...PAGE, titleBlock: 150 })[0].systems[0]
    expect(titled.topLineY).toBe(PAGE.margin + 150 + sp(PRINT_STYLE.frameSystemDistance))
  })

  it('spreads full pages but leaves the last page top-aligned', () => {
    const pages = planPages(Array.from({ length: 9 }, () => box(300)), PAGE)
    const gap = (page: (typeof pages)[number], i: number) =>
      page.systems[i].topLineY - page.systems[i - 1].topLineY - 300
    expect(gap(pages[0], 1)).toBeGreaterThan(sp(PRINT_STYLE.minSystemDistance))
    expect(gap(pages[0], 1)).toBeLessThanOrEqual(sp(PRINT_STYLE.maxSystemDistance) + 1e-6)
    const last = pages[pages.length - 1]
    if (last.systems.length > 1) expect(gap(last, 1)).toBe(sp(PRINT_STYLE.minSystemDistance))
  })

  it('gives an oversized system a page of its own rather than dropping it', () => {
    const pages = planPages([box(300), box(5000), box(300)], PAGE)
    expect(pages.map(p => p.systems.map(s => s.index))).toEqual([[0], [1], [2]])
  })

  it('returns one empty page for an empty score', () => {
    expect(planPages([], PAGE)).toEqual([{ systems: [] }])
  })
})
