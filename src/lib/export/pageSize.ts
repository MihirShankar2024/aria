/**
 * Paper sizes for page mode and printing.
 *
 * Page mode is fluid by default — the engraved width follows the score pane, so measures re-flow
 * as the window resizes. That is pleasant to edit in but useless to print from: the same score
 * would break onto different systems depending on how wide the window happened to be. Choosing a
 * paper size pins the engraved width to a real sheet instead, which makes page mode WYSIWYG and
 * makes a PDF reproducible.
 *
 * Dimensions are CSS pixels at 96dpi, the unit `@page` and the print pipeline both work in.
 */
export type PageSizeId = 'fit' | 'letter' | 'a4'

export interface PageSize {
  id: PageSizeId
  label: string
  /** Full sheet width in CSS px, or null when following the window. */
  widthPx: number | null
  /** `@page size` keyword for the print stylesheet. */
  cssSize: string
}

/** Printer margin on every edge, in CSS px (0.5in at 96dpi). Must match `@page margin` in index.css. */
export const PAGE_MARGIN_PX = 48

export const PAGE_SIZES: Record<PageSizeId, PageSize> = {
  fit: { id: 'fit', label: 'Fit to window', widthPx: null, cssSize: 'auto' },
  letter: { id: 'letter', label: 'US Letter', widthPx: 816, cssSize: 'letter' },   // 8.5in
  a4: { id: 'a4', label: 'A4', widthPx: 794, cssSize: 'A4' },                      // 210mm
}

/**
 * The width available to a page's contents: the sheet less both printer margins. `null` for `fit`,
 * where the caller falls back to the measured pane width.
 */
export function pageContentWidth(id: PageSizeId): number | null {
  const width = PAGE_SIZES[id].widthPx
  return width === null ? null : width - PAGE_MARGIN_PX * 2
}
