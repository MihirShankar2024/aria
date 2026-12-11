/**
 * PDF export, by way of the browser's own print pipeline.
 *
 * There is no PDF library here on purpose. The print engraver (`./engrave`) produces finished
 * pages as SVG, and printing them keeps the output vector, keeps the real fonts, and needs no
 * dependency. The print stylesheet in index.css swaps the app out for those pages.
 *
 * The trade-off is that the user sees a Print dialog and chooses "Save as PDF" themselves.
 */

/**
 * Print once the pages just mounted have actually been painted.
 *
 * Two animation frames cover React's commit and the browser's layout; waiting on `document.fonts`
 * then avoids printing before Bravura has loaded, which would put fallback glyphs in the PDF.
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
  // Margin 0: the engraved pages are full sheets that draw their own margins.
  style.textContent = `@page { size: ${cssSize}; margin: 0; }`
}

/**
 * Load the fonts the engraver measures and draws with BEFORE engraving. Instrument-name widths are
 * measured with canvas text metrics, which silently use a fallback font if the real one is not
 * loaded yet — the name column would then be sized for the wrong font.
 */
export async function loadPrintFonts(): Promise<void> {
  if (!document.fonts?.load) return
  await Promise.all([
    document.fonts.load('30px Bravura'),
    document.fonts.load('16px Lora'),
    document.fonts.load('bold 16px Lora'),
  ]).catch(() => { /* print with whatever is available */ })
}
