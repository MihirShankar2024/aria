import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { LINE_SPACING, LEDGER_REACH } from '../../lib/vexflow/hitTest'
import { markRealPointerMove } from './cursorRelay'

/**
 * In-staff vertical scrolling.
 *
 * A staff card keeps its usual height; pitches far above/below the staff are reached by panning
 * the card's content vertically. The pan is a plain `top` offset on the content (clipped by an
 * `overflow-y: clip` viewport), not native scrolling, so:
 *  - the renderer's SVG geometry is untouched (same output, same snapshot, same print path),
 *  - no native vertical scrollbar appears (layout at rest is pixel-identical to before); a subtle
 *    overlay indicator (StaffVScrollbar) is drawn outside the card instead,
 *  - the card's own horizontal `overflow-x-auto` scroll + scrollSync are unaffected,
 *  - every overlay positioned in content coordinates moves with the notes for free, and all
 *    pointer math (measured from the SVG container's client rect) stays correct.
 *
 * Wheel routing: a vertical-dominant wheel inside the card pans the staff and never chains to the
 * page (even at the limits, so behaviour is predictable). Horizontal / shift / pinch wheels are left
 * to the browser. Outside any card the page scrolls as usual.
 */

export { LEDGER_REACH }
/** Staff-step bounds (0 = top line, 8 = bottom line, one step per line/space) for hover/keys/clicks. */
export const MIN_STEPS_DOWN = -2 * LEDGER_REACH
export const MAX_STEPS_DOWN = 8 + 2 * LEDGER_REACH
export const clampStepsDown = (steps: number): number =>
  Math.min(MAX_STEPS_DOWN, Math.max(MIN_STEPS_DOWN, steps))

/** Ledger guides always drawn per side; the fainter ones past these show only near the cursor. */
const NEAR_GUIDES = 3
/**
 * Which side's far ledger guides to reveal for a cursor at `stepsDown` on stave `key` (0 = single
 * staff / treble, 1 = bass): once the cursor reaches the last always-visible guide on a side, the
 * rest of that side fades in. Matches the renderer's `vf-guides-far-{side}-{key}` groups; the
 * returned token goes in a `data-far-guides` attribute (see index.css).
 */
export function farGuideZone(stepsDown: number | null | undefined, key = 0): string | undefined {
  if (stepsDown == null) return undefined
  if (stepsDown <= -2 * NEAR_GUIDES) return `above-${key}`
  if (stepsDown >= 8 + 2 * NEAR_GUIDES) return `below-${key}`
  return undefined
}

// Room past the farthest reachable ledger line for its notehead, stem, accidental and marks.
const REACH_MARGIN = 3 * LINE_SPACING
// Keep an auto-scrolled cursor at least this far inside the visible window.
const KEEP_VISIBLE_MARGIN = 2 * LINE_SPACING
// Wheel deltas in line / page units (Firefox, some mice) converted to px.
const LINE_PX = 16

export interface StaffVScrollGeometry {
  /** SVG-space y of the highest staff's top line. */
  topLineY: number
  /** SVG-space y of the lowest staff's bottom line. */
  bottomLineY: number
  /** Rendered SVG height. */
  svgHeight: number
  /** The viewport's vertical padding (content already visible above/below the SVG at rest). */
  padY: number
}

/** Pan limits: negative = content shifted down (reveals higher notes), positive = reveals lower. */
export function staffScrollRange({ topLineY, bottomLineY, svgHeight, padY }: StaffVScrollGeometry): { min: number; max: number } {
  const reachTop = topLineY - LEDGER_REACH * LINE_SPACING - REACH_MARGIN
  const reachBottom = bottomLineY + LEDGER_REACH * LINE_SPACING + REACH_MARGIN
  return {
    min: Math.min(0, reachTop + padY),
    max: Math.max(0, reachBottom - svgHeight - padY),
  }
}

export function useStaffVScroll(cardRef: RefObject<HTMLElement | null>, geom: StaffVScrollGeometry) {
  const { min, max } = staffScrollRange(geom)
  const { svgHeight, padY } = geom
  const [offset, setOffsetState] = useState(0)
  const offsetRef = useRef(0)
  const pendingPointerRef = useRef<WheelEvent | null>(null)

  const setOffset = useCallback((next: number) => {
    const v = Math.round(Math.min(max, Math.max(min, next)))
    if (v === offsetRef.current) return false
    offsetRef.current = v
    setOffsetState(v)
    return true
  }, [min, max])

  // Native, non-passive listener: React's onWheel is passive, so it can't stop the page scrolling.
  useEffect(() => {
    const card = cardRef.current
    if (!card) return
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.shiftKey) return                    // pinch-zoom / horizontal intent
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return   // horizontal pan: native card scroll
      e.preventDefault()                                     // inside a staff = staff scroll only
      const unit = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? card.clientHeight : 1
      if (setOffset(offsetRef.current + e.deltaY * unit)) pendingPointerRef.current = e
    }
    card.addEventListener('wheel', onWheel, { passive: false })
    return () => card.removeEventListener('wheel', onWheel)
  }, [cardRef, setOffset])

  // The notes moved under a still pointer: once the new offset is committed to the DOM, re-send
  // the pointer so the hover ghost / drag preview tracks the pitch now under it.
  useLayoutEffect(() => {
    const e = pendingPointerRef.current
    pendingPointerRef.current = null
    const card = cardRef.current
    if (!e || !card) return
    const { clientX, clientY, screenX, screenY, buttons, altKey, metaKey } = e
    const target = document.elementFromPoint(clientX, clientY)
    if (!target || !card.contains(target)) return
    const move = new MouseEvent('mousemove', { bubbles: true, clientX, clientY, screenX, screenY, buttons, altKey, metaKey })
    markRealPointerMove(move)
    target.dispatchEvent(move)
  }, [offset, cardRef])

  /** Pan the least amount that brings content-space y-range [top, bottom] into view. */
  const ensureVisible = useCallback((top: number, bottom: number = top) => {
    const viewTop = offsetRef.current - padY
    const viewBottom = offsetRef.current + svgHeight + padY
    if (top - KEEP_VISIBLE_MARGIN < viewTop) setOffset(top - KEEP_VISIBLE_MARGIN + padY)
    else if (bottom + KEEP_VISIBLE_MARGIN > viewBottom) setOffset(bottom + KEEP_VISIBLE_MARGIN - svgHeight - padY)
  }, [padY, svgHeight, setOffset])

  return { offset, ensureVisible, min, max, setOffset, viewHeight: svgHeight + 2 * padY }
}
