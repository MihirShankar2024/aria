import { useRef } from 'react'

interface Props {
  offset: number
  min: number
  max: number
  /** Height of the card's visible window (SVG + vertical padding). */
  viewHeight: number
  setOffset: (next: number) => unknown
}

const INSET = 6 // px kept clear at the card's top/bottom corners

/**
 * A very faint vertical scroll indicator for in-staff panning (see useStaffVScroll). Rendered as a
 * sibling of the horizontally-scrolling card, so it stays pinned to the card's left edge. The thumb
 * can be dragged; the track is otherwise click-through so it never steals note placement.
 */
export function StaffVScrollbar({ offset, min, max, viewHeight, setOffset }: Props) {
  const trackRef = useRef<HTMLDivElement>(null)
  const range = max - min
  if (range <= 0) return null

  const thumbFrac = viewHeight / (viewHeight + range)
  const posFrac = (offset - min) / range

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const track = trackRef.current
    if (!track) return
    e.preventDefault()
    e.stopPropagation()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const startY = e.clientY
    const startOffset = offset
    const travel = track.clientHeight * (1 - thumbFrac)
    const onMove = (ev: PointerEvent) => {
      if (travel > 0) setOffset(startOffset + ((ev.clientY - startY) / travel) * range)
    }
    const onUp = () => {
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', onUp)
    }
    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointercancel', onUp)
  }

  return (
    <div
      ref={trackRef}
      aria-hidden
      className="absolute left-0.5 pointer-events-none z-10"
      style={{ top: INSET, bottom: INSET, width: 8 }}
    >
      <div
        onPointerDown={onPointerDown}
        onClick={e => e.stopPropagation()}
        className="absolute left-0 w-2 pointer-events-auto cursor-default flex justify-start group"
        style={{ top: `${posFrac * (1 - thumbFrac) * 100}%`, height: `${thumbFrac * 100}%` }}
      >
        <div className="h-full w-[3px] rounded-full bg-black/[0.08] transition-[width,background-color] duration-150 group-hover:w-[5px] group-hover:bg-black/20 group-active:bg-black/25" />
      </div>
    </div>
  )
}
