import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { PlaybackStatus } from '../../types/audio'
import type { ScrollSync } from '../../hooks/useScrollSync'
import type { PlaybackVisual } from '../../hooks/usePlaybackScroll'
import { GRAND_TREBLE_Y, GRAND_BASS_Y } from '../../lib/vexflow/renderer'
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

/** Client y of a card's SVG top: its `data-staff-origin` (which moves with in-staff vertical
 * panning), falling back to the card's top padding. */
const svgTopOf = (card: HTMLElement, cardRect: DOMRect): number =>
  card.querySelector<HTMLElement>('[data-staff-origin]')?.getBoundingClientRect().top ?? cardRect.top + CARD_PY

// Golden palette (RGB triplets so opacity can vary per layer). Tweak here to retune the theme.
const GOLD = '251,191,36'         // amber-400 — the core glow
const GOLD_BRIGHT = '253,230,138' // amber-200 — hot inner highlight

// The invisible click/drag target is a short band on the row the orb rides. It keeps this much
// breathing room from the cards on either side, so the strip never overlaps one and steals its clicks.
const HIT_INSET = 4
// …but never shrinks below this, so a tight gutter is still comfortable to hit.
const MIN_HIT_HEIGHT = 22
// …and never grows past this either. The strip is the dot's own row, not "all the empty space
// going spare": a loose gutter (or the headroom above a lone staff) would otherwise turn into a
// tall invisible band that arms a scrub, and glows the cursor, nowhere near the orb.
const MAX_HIT_HEIGHT = 28
// The band height a lane may claim from the space available to it.
const clampHit = (available: number) => Math.min(MAX_HIT_HEIGHT, Math.max(MIN_HIT_HEIGHT, available))
// Movement under this many px between mousedown and mouseup counts as a click, not a drag.
const CLICK_SLOP = 3
// How bright the cursor sits when parked, when the pointer is over a lane, and while playing.
const IDLE_INTENSITY = 0.45
const HOVER_INTENSITY = 0.8
// A lane the playhead is NOT on is otherwise an invisible strip. It gets a dull rail so the channel
// reads as somewhere the cursor can be dropped, brightening under the pointer, plus a ghost orb
// tracking where a click would land it.
const GHOST_INTENSITY = 0.16
const GHOST_HOVER_INTENSITY = 0.4

interface Props {
  status: PlaybackStatus
  getPlaybackVisual: () => PlaybackVisual | null
  scrollSync: ScrollSync
  mainRef: RefObject<HTMLElement | null>
  /** Card-content x → the snapped transport time the cursor would land on. In page mode x is
   *  page-local, so the page being pointed at comes along to disambiguate it. */
  timeAtContentX: (contentX: number, systemIndex?: number) => number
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
  // A short band on the orb's row — height is set per-frame from the channel the lane sits in.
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

  // The dull "you could drop the cursor here" affordance: a hairline rail down the channel, and a
  // faded orb that rides the pointer along it. Both are decoration — the strip above owns the hits.
  const ghost = document.createElement('div')
  ghost.style.cssText =
    'position:absolute;height:2px;border-radius:9999px;will-change:left,top,width;' +
    `background:linear-gradient(to right, rgba(${GOLD},0) 0%, rgba(${GOLD},0.55) 10%, rgba(${GOLD},0.55) 90%, rgba(${GOLD},0) 100%);`

  const ghostOrb = document.createElement('div')
  ghostOrb.style.cssText =
    'position:absolute;width:14px;height:14px;border-radius:9999px;will-change:left,top;' +
    `background:radial-gradient(circle, #fffef5 0%, rgba(${GOLD_BRIGHT},1) 32%, rgba(${GOLD},1) 66%, rgba(${GOLD},0) 72%);`

  wrap.appendChild(tail)
  wrap.appendChild(orb)
  wrap.appendChild(grab)
  return { hit, trail, wrap, orb, tail, grab, ghost, ghostOrb }
}

/**
 * One lane's screen geometry. `left`/`width` bound its clickable strip — normally the active page
 * (or the scroll container), but a lane on an inactive page is bounded by that page instead.
 * `active` lanes draw the orb and its wake; inactive ones are hit strips only.
 */
interface LaneBox {
  y: number
  hitTop: number
  hitBottom: number
  left: number
  width: number
  active?: boolean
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
    // Where the pointer is, and which lane strip it is over — together they place the ghost orb.
    let pointer: { x: number; y: number } | null = null
    let hoverHit: HTMLElement | null = null
    // Non-null while the pointer is down on a lane or the orb.
    let drag: { startX: number; moved: boolean } | null = null
    // Page mode: the sheet the playhead was on last frame, so a page CHANGE can be detected.
    let lastSystemIndex: number | undefined

    /**
     * The element card-content x is measured from, and the page it belongs to.
     *
     * Scroll mode: the primary scroll container, offset by how far it has scrolled. Page mode: the
     * first staff card of a page — the same kind of element, so the x math below is identical, and
     * nothing scrolls horizontally so there is no offset to subtract. `clientY` picks the page when
     * the pointer is what's driving (a scrub); the playhead's own page drives the render loop.
     */
    const originFor = (systemIndex?: number, clientY?: number): { left: number; scrollLeft: number; page: HTMLElement | null } | null => {
      const main = mainRef.current
      const pages = main ? [...main.querySelectorAll<HTMLElement>('[data-score-page]')] : []
      if (pages.length === 0) {
        const primary = scrollSync.getPrimaryScroll()
        if (!primary) return null
        return { left: primary.getBoundingClientRect().left, scrollLeft: primary.scrollLeft, page: null }
      }
      const page = systemIndex !== undefined
        ? pages.find(p => Number(p.dataset.systemIndex) === systemIndex) ?? null
        : clientY !== undefined
          ? pages.find(p => {
              const r = p.getBoundingClientRect()
              return clientY >= r.top && clientY <= r.bottom
            }) ?? null
          : null
      if (!page) return null
      const card = page.querySelector<HTMLElement>('[data-staff-card]')
      if (!card) return null
      return { left: card.getBoundingClientRect().left, scrollLeft: 0, page }
    }

    /**
     * The lane and tracking-line geometry for one scope: a page in page mode, the whole score pane
     * in scroll mode. Pulled out of the render loop so INACTIVE pages can be measured too — their
     * strips stay clickable even though the comet itself is drawn only on the active page.
     */
    const geometryOf = (scope: HTMLElement) => {
      // The comet rides the channels: inside each grand staff, plus the gutter between every
      // pair of vertically-stacked cards. The tracking lines sit inside each staff's lines.
      const cards = [...scope.querySelectorAll<HTMLElement>('[data-staff-card]')]
      // `rect` is the staff card itself (the tracking lines are measured from its top); `box` is
      // the body the comet rides between. An AI-diff clone carries its label *under* its card, so
      // it marks card+label as one block and the lane clears the label instead of crossing it.
      const rects = cards.map(c => ({
        el: c,
        rect: c.getBoundingClientRect(),
        box: (c.closest('[data-diff-block]') ?? c).getBoundingClientRect(),
        kind: c.dataset.staffCard,
      }))
      // Each lane is a comet height (`y`) plus the gutter it may claim for its hit strip.
      const laneGeom: { y: number; hitTop: number; hitBottom: number }[] = []
      const lineSpans: { top: number; bottom: number }[] = []
      for (const { el, rect, kind } of rects) {
        // The staff pans vertically inside its card, so measure the SVG's own origin.
        const svgTop = svgTopOf(el, rect)
        // Keep each line inside the card's visible window when the staff is panned.
        const span = (top: number, bottom: number) =>
          ({ top: Math.max(top, rect.top), bottom: Math.min(bottom, rect.bottom) })
        if (kind === 'grand') {
          // No comet through the grand-staff channel — just the vertical tracking lines.
          lineSpans.push(span(svgTop + TREBLE_TOP - GUIDE_EXT, svgTop + TREBLE_TOP + STAFF_SPAN + GUIDE_EXT))
          lineSpans.push(span(svgTop + BASS_TOP - GUIDE_EXT, svgTop + BASS_TOP + STAFF_SPAN + GUIDE_EXT))
        } else {
          lineSpans.push(span(svgTop + SINGLE_TOP - GUIDE_EXT, svgTop + SINGLE_TOP + STAFF_SPAN + GUIDE_EXT))
        }
      }
      // The hit strip is a short band on the orb's own row, centred in the gutter: wide enough to
      // click anywhere along the channel to seek, short enough that it stays recognisably "where
      // the dot lives" however far apart the cards drift.
      for (let i = 0; i < rects.length - 1; i++) {
        const top = rects[i].box.bottom
        const bottom = rects[i + 1].box.top
        const y = (top + bottom) / 2
        const half = clampHit(bottom - top - 2 * HIT_INSET) / 2
        laneGeom.push({ y, hitTop: y - half, hitBottom: y + half })
      }
      // Single solo staff: there is no gutter between cards to ride, so the lane goes ABOVE the
      // staff, on the instrument-name row. Below the staff it would be adrift in empty space —
      // and in page mode it would land on the next page's header entirely.
      //
      // The name row is the natural home: it is already reserved chrome (nothing is drawn there,
      // so the lane steals no note-entry clicks), it sits right beside the label the orb relates
      // to, and it stays inside the card's own block instead of floating past its edge.
      if (laneGeom.length === 0 && rects.length > 0) {
        const { el, rect, kind } = rects[0]
        const svgTop = svgTopOf(el, rect)
        // The staff's own guide lines start here — a grand staff's treble sits higher than a lone one.
        const guideTop = svgTop + (kind === 'grand' ? TREBLE_TOP : SINGLE_TOP) - GUIDE_EXT
        // The header lives outside the card, just above it — but not as a direct sibling (the
        // canvas wraps its card in its own positioning div), so walk up until an ancestor owns
        // one. Falls back to the card's top padding when it is missing, or sits below (an AI-diff
        // clone labels itself underneath).
        let header: HTMLElement | null = null
        for (let node = el.parentElement, hops = 0; node && !header && hops < 4; node = node.parentElement, hops++) {
          header = node.querySelector<HTMLElement>('[data-track-header]')
        }
        const hRect = header?.getBoundingClientRect()
        const y = hRect && hRect.bottom <= rect.top + 1
          ? hRect.top + hRect.height / 2
          : rect.top + CARD_PY / 2
        // Same short band as a gutter lane, centred on the orb — NOT the whole headroom above the
        // staff. It is still clipped to stay clear of the guide lines, so it can never eat a click
        // meant for note entry on a high ledger note.
        const half = clampHit(hRect?.height ?? CARD_PY) / 2
        laneGeom.push({
          y,
          hitTop: y - half,
          hitBottom: Math.min(y + half, guideTop - HIT_INSET),
        })
      }
      return { laneGeom, lineSpans }
    }

    const timeAtClientX = (clientX: number, clientY: number): number | null => {
      const origin = originFor(undefined, clientY)
      if (!origin) return null
      const cx = clientX - origin.left + origin.scrollLeft
      const systemIndex = origin.page ? Number(origin.page.dataset.systemIndex) : undefined
      return cbRef.current.timeAtContentX(cx, systemIndex)
    }

    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return
      e.preventDefault()   // don't start a text selection while dragging
      drag = { startX: e.clientX, moved: false }
      cbRef.current.onScrubStart()
      for (const l of lanes) l.grab.style.cursor = 'grabbing'
    }

    const onWindowMove = (e: MouseEvent) => {
      pointer = { x: e.clientX, y: e.clientY }
      if (!drag) return
      if (Math.abs(e.clientX - drag.startX) >= CLICK_SLOP) drag.moved = true
      if (!drag.moved) return
      const t = timeAtClientX(e.clientX, e.clientY)
      if (t !== null) cbRef.current.onScrubMove(t)
    }

    const onWindowUp = (e: MouseEvent) => {
      if (!drag) return
      drag = null
      for (const l of lanes) l.grab.style.cursor = 'grab'
      // A click that never moved still seeks — to wherever it landed.
      const t = timeAtClientX(e.clientX, e.clientY)
      if (t !== null) cbRef.current.onScrubEnd(t)
    }

    const armLane = (l: ReturnType<typeof createLane>) => {
      for (const el of [l.hit, l.grab]) {
        el.addEventListener('mousedown', onDown)
        el.addEventListener('mouseenter', () => { hovering = true; hoverHit = l.hit })
        el.addEventListener('mouseleave', () => { hovering = false; if (hoverHit === l.hit) hoverHit = null })
      }
    }

    window.addEventListener('mousemove', onWindowMove)
    window.addEventListener('mouseup', onWindowUp)

    /**
     * Put the overlay away when there is nothing to draw. Fading the root is not enough on its own:
     * an opacity-0 strip still hit-tests, and a frame that bails out leaves every lane frozen at the
     * screen position it last held — while the score underneath keeps moving (scrolling, re-paging,
     * a sidebar opening). A strip left live then becomes an invisible band across the staff that
     * swallows note-entry clicks. The main path re-sets `display` on every lane element each frame,
     * so parked lanes come back on their own as soon as there is a comet to show again.
     */
    const park = () => {
      root.style.opacity = '0'
      for (const l of lanes) for (const el of [l.trail, l.wrap, l.hit, l.ghost, l.ghostOrb]) el.style.display = 'none'
      hovering = false
      hoverHit = null
    }

    const tick = () => {
      raf = requestAnimationFrame(tick)
      const v = getPlaybackVisual()
      const main = mainRef.current
      const origin = main ? originFor(v?.systemIndex) : null
      if (!v || !main || !origin) { park(); return }

      // In page mode the comet lives entirely within the page the playhead is on: that page bounds
      // it horizontally and supplies the staves it spans. In scroll mode the primary scroll
      // container plays both roles, exactly as before.
      const bounds = origin.page ?? scrollSync.getPrimaryScroll()
      if (!bounds) { park(); return }

      // Page mode's answer to scroll mode's horizontal auto-scroll: when the music crosses onto a
      // new sheet, bring that sheet into view. Only while playing — a parked cursor must never yank
      // the view around under someone who is scrolling to read.
      if (origin.page && v.systemIndex !== lastSystemIndex) {
        if (statusRef.current === 'playing' && lastSystemIndex !== undefined) {
          origin.page.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
        }
        lastSystemIndex = v.systemIndex
      }
      const pRect = bounds.getBoundingClientRect()
      const mRect = main.getBoundingClientRect()
      const screenX = origin.left + v.contentX - origin.scrollLeft
      // Where the elapsed trail begins on screen, clamped into the card so the band never
      // spills left of the staff even after the music has scrolled far past the start.
      const startScreenX = Math.max(pRect.left, origin.left + v.startX - origin.scrollLeft)
      // The comet itself is only drawn while its position is inside the visible bounds — but the
      // lanes are NOT parked when it scrolls out of view. Their strips stay live so the channel can
      // still be clicked to seek the cursor back into sight; those lanes simply render as the dull
      // ghost rail, exactly like a lane on a page the playhead is not on.
      const cometOn = screenX >= pRect.left - 4 && screenX <= pRect.right + 4

      const { laneGeom, lineSpans } = geometryOf(origin.page ?? main)
      // Every OTHER page still gets its lane strips, so clicking a channel on a page the playhead
      // is not on seeks there. Only the strips: the orb, its wake and the tracking lines stay on
      // the page the music is actually on.
      const inactiveLanes: LaneBox[] = []
      if (origin.page) {
        for (const p of main.querySelectorAll<HTMLElement>('[data-score-page]')) {
          if (p === origin.page) continue
          const r = p.getBoundingClientRect()
          for (const l of geometryOf(p).laneGeom) inactiveLanes.push({ ...l, left: r.left, width: r.width })
        }
      }

      // Clip to the scrolling viewport so nothing bleeds over the toolbar.
      const visLanes: LaneBox[] = [
        ...laneGeom.map(l => ({ ...l, left: pRect.left, width: pRect.width, active: cometOn })),
        ...inactiveLanes,
      ]
        .filter(l => l.y >= mRect.top + 4 && l.y <= mRect.bottom - 4)
        .sort((a, b) => a.y - b.y)
        // The strip is fixed-position, so clip it to the scroller or it would swallow clicks
        // meant for the toolbar above and the transport below.
        .map(l => ({
          ...l,
          hitTop: Math.max(l.hitTop, mRect.top + 4),
          hitBottom: Math.min(l.hitBottom, mRect.bottom - 4),
        }))
      // The tracking lines mark the comet's x inside each staff, so they go with it off screen.
      const visLines = (cometOn ? lineSpans : [])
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
        root.appendChild(l.ghost)
        root.appendChild(l.ghostOrb)
        root.appendChild(l.trail)
        root.appendChild(l.wrap)
        root.appendChild(l.hit)
      }
      lanes.forEach((l, i) => {
        const on = i < visLanes.length
        for (const el of [l.trail, l.wrap, l.hit, l.ghost, l.ghostOrb]) el.style.display = on ? 'block' : 'none'
      })

      // Subtle throb: a small swell and a touch of extra glow on each note onset.
      const orbScale = 1 + 0.12 * pulse
      const glow = `0 0 ${6 + 7 * pulse}px ${2 + 3 * pulse}px rgba(${GOLD},${(0.4 + 0.18 * pulse) * intensity})`
      const trailW = Math.max(0, screenX - startScreenX)
      visLanes.forEach(({ y, hitTop, hitBottom, left, width, active }, i) => {
        const l = lanes[i]
        // The orb and its wake belong to the page the music is on. Lanes on other pages carry the
        // hit strip alone — invisible, but live: clicking one seeks the cursor onto that page.
        for (const el of [l.trail, l.wrap]) el.style.display = active ? 'block' : 'none'
        if (active) {
          l.trail.style.left = `${startScreenX}px`
          l.trail.style.top = `${y - 8}px`
          l.trail.style.width = `${trailW}px`
          l.trail.style.opacity = `${intensity}`
          l.wrap.style.transform = `translate(${screenX}px, ${y}px)`
          l.wrap.style.opacity = `${intensity}`
          l.orb.style.transform = `scale(${orbScale})`
          l.orb.style.boxShadow = glow
          l.tail.style.opacity = `${0.5 + 0.2 * pulse}`
        }
        // An inactive lane shows the dull cursor instead: the rail marks the whole placeable
        // channel, and while the pointer is inside it a faded orb sits where a click would seek to.
        const hovered = !active && hoverHit === l.hit && pointer !== null
        l.ghost.style.display = active ? 'none' : 'block'
        l.ghostOrb.style.display = hovered ? 'block' : 'none'
        if (!active) {
          l.ghost.style.left = `${left}px`
          l.ghost.style.width = `${Math.max(0, width)}px`
          l.ghost.style.top = `${y - 1}px`
          l.ghost.style.opacity = `${hovered ? GHOST_HOVER_INTENSITY : GHOST_INTENSITY}`
          if (hovered && pointer) {
            l.ghostOrb.style.left = `${pointer.x - 7}px`
            l.ghostOrb.style.top = `${y - 7}px`
            l.ghostOrb.style.opacity = `${IDLE_INTENSITY}`
          }
        }
        // The hit strip spans the visible width of its own page (or card), and the gutter's height.
        l.hit.style.left = `${left}px`
        l.hit.style.width = `${Math.max(0, width)}px`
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
