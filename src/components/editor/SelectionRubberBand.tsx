import { createPortal } from 'react-dom'
import type { SelectionDrag } from './noteSelection'

/** The rubber band itself: one box in client coords so it spans every staff seamlessly. Portalled
 *  to <body> because a transformed ancestor (e.g. a centred dialog) would re-anchor `fixed`. */
export function SelectionRubberBand({ drag }: { drag: SelectionDrag | null }) {
  if (!drag) return null
  return createPortal(
    <div
      className="fixed pointer-events-none z-[60]"
      style={{
        left: Math.min(drag.sx, drag.cx),
        top: Math.min(drag.sy, drag.cy),
        width: Math.abs(drag.cx - drag.sx),
        height: Math.abs(drag.cy - drag.sy),
        background: 'rgba(139,92,246,0.08)',
        border: '1.5px dashed rgba(139,92,246,0.8)',
      }}
    />,
    document.body,
  )
}
