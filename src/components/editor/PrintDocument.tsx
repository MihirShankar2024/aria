import { createPortal } from 'react-dom'
import type { PrintPage } from '../../lib/export/engrave'

/**
 * The engraved pages, mounted only while printing.
 *
 * Portalled to <body> so the print stylesheet can hide the whole app with one rule and show just
 * these sheets — the editor's own DOM is never restyled or re-laid-out to print. On screen the
 * container is hidden, so mounting it is invisible to the user.
 */
export function PrintDocument({ pages }: { pages: PrintPage[] }) {
  return createPortal(
    <div data-print-only="">
      {pages.map((page, i) => (
        <div
          key={i}
          data-print-page=""
          style={{ width: page.widthPx, height: page.heightPx }}
          dangerouslySetInnerHTML={{ __html: page.svg }}
        />
      ))}
    </div>,
    document.body,
  )
}
