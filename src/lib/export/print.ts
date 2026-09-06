/**
 * PDF export, by way of the browser's own print pipeline.
 *
 * There is no PDF library here on purpose. The score is already laid out as paginated DOM — see
 * `paginate` and the `[data-score-page]` sheets — and printing it keeps the output vector, keeps
 * the real fonts, and needs no dependency. The visible score is not a single SVG (VexFlow's SVG,
 * absolutely-positioned annotation spans and overlay SVGs are separate layers), so composing one
 * document ourselves would mean reimplementing that stacking; the print stylesheet in index.css
 * simply hides the chrome and lets the browser flow the sheets onto paper.
 *
 * The trade-off is that the user sees a Print dialog and chooses "Save as PDF" themselves.
 */

/**
 * Print once the pending layout change has actually been painted.
 *
 * Callers switch to page mode and pin a paper width immediately before printing, so going straight
 * to `window.print()` would snapshot the old layout. Two animation frames cover React's commit and
 * the browser's re-layout; waiting on `document.fonts` then avoids printing before Bravura has
 * loaded, which would put fallback glyphs in the PDF.
 */
export function printWhenReady(onDone?: () => void): void {
  const finish = () => {
    window.removeEventListener('afterprint', finish)
    onDone?.()
  }

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const go = () => {
        window.addEventListener('afterprint', finish)
        window.print()
      }
      // `document.fonts` is unavailable in some environments; printing anyway beats not printing.
      if (document.fonts?.ready) document.fonts.ready.then(go, go)
      else go()
    })
  })
}

/**
 * Set the paper size the print dialog defaults to.
 *
 * `@page` cannot be scoped by a selector, so a static stylesheet can only ever declare ONE size.
 * The rule is therefore owned here, in a dedicated <style> element rewritten before each print.
 */
const PAGE_STYLE_ID = 'aria-print-page-size'

export function setPrintPageSize(cssSize: string): void {
  let style = document.getElementById(PAGE_STYLE_ID) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = PAGE_STYLE_ID
    document.head.appendChild(style)
  }
  style.textContent = `@page { size: ${cssSize}; margin: 0.5in; }`
}
