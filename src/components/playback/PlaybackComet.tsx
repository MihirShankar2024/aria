import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { PlaybackStatus } from '../../types/audio'
import type { ScrollSync } from '../../hooks/useScrollSync'
import type { PlaybackVisual } from '../../hooks/usePlaybackScroll'
import { GRAND_TREBLE_Y, GRAND_BASS_Y, STAFF_HEIGHT } from '../../lib/vexflow/renderer'
import { STAVE_TOP_OFFSET, LINE_SPACING } from '../../lib/vexflow/hitTest'

// A staff card's top padding (py-8). The vexflow SVG starts this far below the card top.
const CARD_PY = 32
// Span (top line → bottom line) of a 5-line stave, relative to the SVG top.
const STAFF_SPAN = 4 * LINE_SPACING
// The three faint ledger guide lines drawn above and below each stave (renderer lines
// -1..-3 and 5..7), so the tracking line is tall enough to reach them.
const GUIDE_EXT = 3 * LINE_SPACING
const staffTop = (staveTopY: number) => staveTopY + STAVE_TOP_OFFSET
const TREBLE_TOP = staffTop(GRAND_TREBLE_Y) // grand staff, treble
const BASS_TOP = staffTop(GRAND_BASS_Y)     // grand staff, bass
const SINGLE_TOP = staffTop(48)             // lone staff (StaffCanvas STAVE_Y = 48)

// Golden palette (RGB triplets so opacity can vary per layer). Tweak here to retune the theme.
const GOLD = '251,191,36'         // amber-400 — the core glow
const GOLD_BRIGHT = '253,230,138' // amber-200 — hot inner highlight

// The invisible click/drag target fills the gutter between two staff cards, minus this much
// breathing room at each end so the strip never overlaps a card and steals its clicks.
const HIT_INSET = 4
// …but never shrinks below this, so a tight gutter is still comfortable to hit.
const MIN_HIT_HEIGHT = 22
// Movement under this many px between mousedown and mouseup counts as a click, not a drag.
const CLICK_SLOP = 3
// How bright the cursor sits when parked, when the pointer is over a lane, and while playing.
const IDLE_INTENSITY = 0.45
const HOVER_INTENSITY = 0.8

interface Props {
  status: PlaybackStatus
  getPlaybackVisual: () => PlaybackVisual | null
  scrollSync: ScrollSync
  mainRef: RefObject<HTMLElement | null>
  /** Card-content x → the snapped transport time the cursor would land on. */
  timeAtContentX: (contentX: number) => number
  /** Drag lifecycle: silence audio, preview a position, then commit it. */
  onScrubStart: () => void
  onScrubMove: (sec: number) => void
  onScrubEnd: (sec: number) => void
}

// Build the DOM for one comet lane: an elapsed trail band, plus a glowing orb with a comet
// tail, plus the invisible full-width strip that makes the lane clickable and the orb draggable.
// Positions are driven imperatively in the rAF loop, so playback never re-renders React.
function createLane() {
  const hit = document.createElement('div')
  // Height is set per-frame from the gutter the lane sits in.
  hit.style.cssText = 'position:absolute;pointer-events:auto;cursor:pointer;'

  const trail = document.createElement('div')
  trail.style.cssText =
    'position:absolute;height:16px;border-radius:9999px;filter:blur(3px);will-change:left,width;' +
    `background:linear-gradient(to right, rgba(${GOLD},0) 0%, rgba(${GOLD},0.10) 55%, rgba(${GOLD},0.30) 100%);`

  const wrap = document.createElement('div')
  wrap.style.cssText = 'position:absolute;left:0;top:0;will-change:transform;'

  const tail = document.createElement('div')
  tail.style.cssText =
    'position:absolute;left:-92px;top:-4px;width:92px;height:8px;border-radius:9999px;filter:blur(2px);' +
    `background:linear-gradient(to right, rgba(${GOLD},0) 0%, rgba(${GOLD_BRIGHT},0.7) 100%);`

  const orb = document.createElement('div')
  orb.style.cssText =
    'position:absolute;left:-9px;top:-9px;width:18px;height:18px;border-radius:9999px;will-change:transform;' +
    `background:radial-gradient(circle, #fffef5 0%, rgba(${GOLD_BRIGHT},1) 32%, rgba(${GOLD},1) 66%, rgba(${GOLD},0) 72%);`

  // A larger transparent grab area over the orb, so the 18px dot is comfortable to catch.
  const grab = document.createElement('div')
  grab.style.cssText =
    'position:absolute;left:-14px;top:-14px;width:28px;height:28px;border-radius:9999px;pointer-events:auto;cursor:grab;'

  wrap.appendChild(tail)
  wrap.appendChild(orb)
  wrap.appendChild(grab)
  return { hit, trail, wrap, orb, tail, grab }
}

// A thin vertical playhead line that sits inside one staff (top line → bottom line).
function createLine() {
  const el = document.createElement('div')
  el.style.cssText =
    'position:absolute;width:2px;border-radius:9999px;transform:translateX(-1px);will-change:left,top,height;' +
    `background:linear-gradient(to bottom, rgba(${GOLD},0.25) 0%, rgba(${GOLD},0.75) 50%, rgba(${GOLD},0.25) 100%);`
  return el
}

/**
 * The playback cursor: a golden orb with a comet tail riding the channels between staves, trailing a
 * luminous wake back to the start to show how much has elapsed, with a thin vertical line tracking
 * the same position inside each staff.
 *
 * It is always present once there is music — dimmed while parked, full glow while playing. The lanes
 * are the only interactive part of the overlay (the rest stays click-through, so staff clicks still
 * belong to note entry): clicking a lane jumps the cursor to the nearest onset, and the orb can be
 * dragged along it.
 */
export function PlaybackComet({ status, getPlaybackVisual, scrollSync, mainRef, timeAtContentX, onScrubStart, onScrubMove, onScrubEnd }: Props) {
  const rootRef = useRef<HTMLDivElement>(null)
  // Handlers and status live in the imperative rAF world but change on every render; mirror them
  // into refs so the effect below never has to tear down its DOM to pick up new props.
  const cbRef = useRef({ timeAtContentX, onScrubStart, onScrubMove, onScrubEnd })
  const statusRef = useRef(status)
  useEffect(() => {
    cbRef.current = { timeAtContentX, onScrubStart, onScrubMove, onScrubEnd }
    statusRef.current = status
  })

  useEffect(() => {
    const root = rootRef.current
    if (!root) return

    const lanes: ReturnType<typeof createLane>[] = []
    const lines: HTMLDivElement[] = []
    let raf = 0
    let hovering = false
    // Non-null while the pointer is down on a lane or the orb.
    let drag: { startX: number; moved: boolean } | null = null

    // Screen x → card-content x: the inverse of the `screenX` math in the render loop below.
    const contentXAt = (clientX: number): number | null => {
      const primary = scrollSync.getPrimaryScroll()
      if (!primary) return null
      return clientX - primary.getBoundingClientRect().left + primary.scrollLeft
    }

    const timeAtClientX = (clientX: number): number | null => {
      const cx = contentXAt(clientX)
      return cx === null ? null : cbRef.current.timeAtContentX(cx)
    }

    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return
      e.preventDefault()   // don't start a text selection while dragging
      drag = { startX: e.clientX, moved: false }
      cbRef.current.onScrubStart()
      for (const l of lanes) l.grab.style.cursor = 'grabbing'
    }

    const onWindowMove = (e: MouseEvent) => {
      if (!drag) return
      if (Math.abs(e.clientX - drag.startX) >= CLICK_SLOP) drag.moved = true
      if (!drag.moved) return
      const t = timeAtClientX(e.clientX)
      if (t !== null) cbRef.current.onScrubMove(t)
    }

    const onWindowUp = (e: MouseEvent) => {
      if (!drag) return
      drag = null
      for (const l of lanes) l.grab.style.cursor = 'grab'
      // A click that never moved still seeks — to wherever it landed.
      const t = timeAtClientX(e.clientX)
      if (t !== null) cbRef.current.onScrubEnd(t)
    }

    const onEnter = () => { hovering = true }
    const onLeave = () => { hovering = false }

    const armLane = (l: ReturnType<typeof createLane>) => {
      for (const el of [l.hit, l.grab]) {
        el.addEventListener('mousedown', onDown)
        el.addEventListener('mouseenter', onEnter)
        el.addEventListener('mouseleave', onLeave)
      }
    }

    window.addEventListener('mousemove', onWindowMove)
    window.addEventListener('mouseup', onWindowUp)

    const tick = () => {
      raf = requestAnimationFrame(tick)
      const v = getPlaybackVisual()
      const primary = scrollSync.getPrimaryScroll()
      const main = mainRef.current
      if (!v || !primary || !main) { root.style.opacity = '0'; return }

      const pRect = primary.getBoundingClientRect()
      const mRect = main.getBoundingClientRect()
      const screenX = pRect.left + v.contentX - primary.scrollLeft
      // Where the elapsed trail begins on screen, clamped into the card so the band never
      // spills left of the staff even after the music has scrolled far past the start.
      const startScreenX = Math.max(pRect.left, pRect.left + v.startX - primary.scrollLeft)
      if (screenX < pRect.left - 4 || screenX > pRect.right + 4) { root.style.opacity = '0'; return }

      // The comet rides the channels: inside each grand staff, plus the gutter between every
      // pair of vertically-stacked cards. The tracking lines sit inside each staff's lines.
      const cards = [...main.querySelectorAll<HTMLElement>('[data-staff-card]')]
      // `rect` is the staff card itself (the tracking lines are measured from its top); `box` is
      // the body the comet rides between. An AI-diff clone carries its label *under* its card, so
      // it marks card+label as one block and the lane clears the label instead of crossing it.
      const rects = cards.map(c => ({
        rect: c.getBoundingClientRect(),
        box: (c.closest('[data-diff-block]') ?? c).getBoundingClientRect(),
        kind: c.dataset.staffCard,
      }))
      // Each lane is a comet height (`y`) plus the gutter it may claim for its hit strip.
      const laneGeom: { y: number; hitTop: number; hitBottom: number }[] = []
      const lineSpans: { top: number; bottom: number }[] = []
      for (const { rect, kind } of rects) {
        const svgTop = rect.top + CARD_PY
        if (kind === 'grand') {
          // No comet through the grand-staff channel — just the vertical tracking lines.
          lineSpans.push({ top: svgTop + TREBLE_TOP - GUIDE_EXT, bottom: svgTop + TREBLE_TOP + STAFF_SPAN + GUIDE_EXT })
          lineSpans.push({ top: svgTop + BASS_TOP - GUIDE_EXT, bottom: svgTop + BASS_TOP + STAFF_SPAN + GUIDE_EXT })
        } else {
          lineSpans.push({ top: svgTop + SINGLE_TOP - GUIDE_EXT, bottom: svgTop + SINGLE_TOP + STAFF_SPAN + GUIDE_EXT })
        }
      }
      // The whole gutter between two cards is dead space, so hand all of it (bar a few px at
      // each edge) to the lane's hit strip — the orb is easy to grab anywhere in the channel.
      for (let i = 0; i < rects.length - 1; i++) {
        const top = rects[i].box.bottom
        const bottom = rects[i + 1].box.top
        const y = (top + bottom) / 2
        const half = Math.max(MIN_HIT_HEIGHT, bottom - top - 2 * HIT_INSET) / 2
        laneGeom.push({ y, hitTop: y - half, hitBottom: y + half })
      }
      // Single solo staff with no neighbour and no inner channel: the orb rides beneath the
      // card, so its lane owns everything from just under the staff's guide lines (any higher
      // and it would eat note-entry clicks) down to the bottom of the scroller — all of it is
      // empty. Note the orb sits *below* the card's own box, so the card edge is no bound here.
      if (laneGeom.length === 0 && rects.length > 0) {
        const svgTop = rects[0].rect.top + CARD_PY
        const y = svgTop + SINGLE_TOP + STAFF_HEIGHT
        const hitTop = svgTop + SINGLE_TOP + STAFF_SPAN + GUIDE_EXT + HIT_INSET
        laneGeom.push({
          y,
          hitTop: Math.min(hitTop, y - MIN_HIT_HEIGHT / 2),
          hitBottom: Math.max(mRect.bottom, y + MIN_HIT_HEIGHT / 2),
        })
      }

      // Clip to the scrolling viewport so nothing bleeds over the toolbar.
      const visLanes = laneGeom
        .filter(l => l.y >= mRect.top + 4 && l.y <= mRect.bottom - 4)
        .sort((a, b) => a.y - b.y)
        // The strip is fixed-position, so clip it to the scroller or it would swallow clicks
        // meant for the toolbar above and the transport below.
        .map(l => ({
          ...l,
          hitTop: Math.max(l.hitTop, mRect.top + 4),
          hitBottom: Math.min(l.hitBottom, mRect.bottom - 4),
        }))
      const visLines = lineSpans
        .map(s => ({ top: Math.max(s.top, mRect.top + 4), bottom: Math.min(s.bottom, mRect.bottom - 4) }))
        .filter(s => s.bottom - s.top > 1)
      root.style.opacity = visLanes.length || visLines.length ? '1' : '0'

      // Parked cursors sit dim; hovering a lane or grabbing the orb brightens it toward the
      // full-strength look playback has.
      const playing = statusRef.current === 'playing'
      const intensity = playing ? 1 : drag || hovering ? HOVER_INTENSITY : IDLE_INTENSITY
      // Only a live transport throbs — a parked cursor would pulse on a note it hasn't played.
      const pulse = playing && !drag ? v.pulse : 0

      // ── Comet lanes ──
      while (lanes.length < visLanes.length) {
        const l = createLane()
        lanes.push(l)
        armLane(l)
        root.appendChild(l.trail)
        root.appendChild(l.wrap)
        root.appendChild(l.hit)
      }
      lanes.forEach((l, i) => {
        const on = i < visLanes.length
        for (const el of [l.trail, l.wrap, l.hit]) el.style.display = on ? 'block' : 'none'
      })

      // Subtle throb: a small swell and a touch of extra glow on each note onset.
      const orbScale = 1 + 0.12 * pulse
      const glow = `0 0 ${6 + 7 * pulse}px ${2 + 3 * pulse}px rgba(${GOLD},${(0.4 + 0.18 * pulse) * intensity})`
      const trailW = Math.max(0, screenX - startScreenX)
      visLanes.forEach(({ y, hitTop, hitBottom }, i) => {
        const l = lanes[i]
        l.trail.style.left = `${startScreenX}px`
        l.trail.style.top = `${y - 8}px`
        l.trail.style.width = `${trailW}px`
        l.trail.style.opacity = `${intensity}`
        l.wrap.style.transform = `translate(${screenX}px, ${y}px)`
        l.wrap.style.opacity = `${intensity}`
        l.orb.style.transform = `scale(${orbScale})`
        l.orb.style.boxShadow = glow
        l.tail.style.opacity = `${0.5 + 0.2 * pulse}`
        // The hit strip spans the visible width of the staff card, and the gutter's height.
        l.hit.style.left = `${pRect.left}px`
        l.hit.style.width = `${Math.max(0, pRect.width)}px`
        l.hit.style.top = `${hitTop}px`
        l.hit.style.height = `${Math.max(0, hitBottom - hitTop)}px`
      })

      // ── Vertical tracking lines inside each staff ──
      while (lines.length < visLines.length) { const el = createLine(); lines.push(el); root.appendChild(el) }
      lines.forEach((el, i) => {
        const on = i < visLines.length
        el.style.display = on ? 'block' : 'none'
        if (!on) return
        const s = visLines[i]
        el.style.left = `${screenX}px`
        el.style.top = `${s.top}px`
        el.style.height = `${s.bottom - s.top}px`
        el.style.opacity = `${intensity}`
      })
    }

    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('mousemove', onWindowMove)
      window.removeEventListener('mouseup', onWindowUp)
      root.replaceChildren()
    }
  }, [getPlaybackVisual, scrollSync, mainRef])

  return <div ref={rootRef} className="pointer-events-none fixed inset-0 z-40 opacity-0" aria-hidden />
}
