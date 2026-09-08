import { useCallback, useEffect, useRef } from 'react'
import type { Score } from '../types/score'
import type { PlaybackStatus } from '../types/audio'
import type { ScrollSync } from './useScrollSync'
import { buildPlaybackTimeline, buildPagedPlaybackTimeline, xAtTime, xAtTimeSmooth, timeAtX, timeAtPageX, snapToOnset, systemIndexAtTime, type PlaybackTimelinePoint } from '../lib/playback/timeline'
import { buildSoundingSchedule, writtenOnsets } from '../lib/playback/schedule'
import type { SystemLayout } from '../lib/vexflow/renderer'

const CARD_PAD = 16
const RIGHT_MARGIN = 48
const SCROLL_COOLDOWN_MS = 500

export interface PlaybackVisual {
  contentX: number
  startX: number
  pulse: number
  /** Page mode: the page `contentX` is measured on. Undefined in scroll mode. */
  systemIndex?: number
}

interface UsePlaybackScrollOptions {
  scrollSync: ScrollSync
  score: Score
  /** The engraved system layout — the source of every x in the timeline. */
  system: SystemLayout
  /**
   * Page mode's layout: one justified system per page. When present it supersedes `system` as the
   * timeline's source, and every x the hook returns becomes page-local (paired with a
   * `systemIndex`). Undefined in scroll mode.
   */
  pages?: { start: number; layout: SystemLayout }[] | null
  status: PlaybackStatus
  /** The live cursor position (transport while playing, parked cursor otherwise). */
  getPositionSec: () => number
  /** Selected event ids, if any. A selection scopes the seek domain: the cursor lives among those
   *  notes only, exactly as if they were the whole piece. */
  selectedEventIds?: Set<string>
}

/**
 * Owns the time↔x timeline: scrolls the staves so the playhead stays in view during playback, and
 * serves the coordinate conversions the cursor needs to be dragged (`timeAtContentX`) and drawn
 * (`getPlaybackVisual`).
 */
export function usePlaybackScroll({ scrollSync, score, system, pages, status, getPositionSec, selectedEventIds }: UsePlaybackScrollOptions) {
  const timelineRef = useRef<PlaybackTimelinePoint[]>([{ time: 0, x: 0 }])
  // Onsets the cursor may snap to — the full timeline, or just the selection's onsets.
  const seekPointsRef = useRef<PlaybackTimelinePoint[]>([{ time: 0, x: 0 }])
  // Where the music stops sounding: the far edge of the cursor's valid range.
  const domainEndRef = useRef(0)
  const suppressScrollUntil = useRef(0)

  // Onsets come from the SOUNDING schedule (every part, both voices); x comes from the system's
  // shared column table, which covers every part's and voice's onsets exactly. Since every staff
  // places a given beat at the same x, one timeline serves all of them.
  const rebuild = useCallback(() => {
    const timeline = pages ? buildPagedPlaybackTimeline(score, pages) : buildPlaybackTimeline(score, system)
    timelineRef.current = timeline
    const scoped = selectedEventIds?.size ? { includeNoteIds: selectedEventIds } : undefined
    const { totalSec } = buildSoundingSchedule(score, scoped)
    // The domain is built from WRITTEN onsets, rests included: a piece (or a selection) that opens
    // with a rest starts at that rest, so the cursor parks where the music begins rather than
    // skipping ahead to the first audible attack.
    const onsets = writtenOnsets(score, scoped)
    if (onsets.length === 0) { seekPointsRef.current = timeline; domainEndRef.current = totalSec; return }
    // The cursor may sit anywhere up to where the music STOPS — well past the last onset, since
    // that event still occupies time. (Snapping is a separate question: only onsets are targets.)
    domainEndRef.current = selectedEventIds?.size
      ? onsets.reduce((end, o) => Math.max(end, o.endSec), 0)
      : totalSec

    if (selectedEventIds?.size) {
      // A selection is the whole piece: the cursor lives on its onsets and nowhere else.
      const times = [...new Set(onsets.map(o => o.startSec))].sort((a, b) => a - b)
      seekPointsRef.current = times.map(t => ({ time: t, x: xAtTimeSmooth(timeline, t) }))
      return
    }
    // Otherwise the cursor may sit on any engraved position from the first event to the last —
    // including empty bars in between, but never the leading or trailing empty grid, which would
    // park it somewhere nothing is written.
    let first = Infinity
    let last = 0
    for (const o of onsets) { first = Math.min(first, o.startSec); last = Math.max(last, o.startSec) }
    const within = timeline.filter(p => p.time >= first - 1e-9 && p.time <= last + 1e-9)
    seekPointsRef.current = within.length ? within : [{ time: first, x: xAtTimeSmooth(timeline, first) }]
  }, [score, system, pages, selectedEventIds])

  useEffect(() => { rebuild() }, [rebuild])

  /** Start of the seek domain: the first note, or the first selected note. */
  const getHomeSec = useCallback(() => seekPointsRef.current[0]?.time ?? 0, [])
  /** End of the seek domain — where the music stops sounding, not merely the last onset. */
  const getDomainEndSec = useCallback(() => domainEndRef.current, [])

  // Per-frame playhead readout for visual overlays (the comet). Returns the playhead's
  // x in card-content coordinates (same space as the scroll math below) plus a 0–1
  // `pulse` that spikes to 1 on each note onset and decays, so the orb can throb in time.
  const getPlaybackVisual = useCallback((): PlaybackVisual | null => {
    if (!system.measureCount) return null
    const t = getPositionSec()
    const points = timelineRef.current
    let lastOnset = 0
    for (const p of points) {
      if (p.time > t) break
      lastOnset = p.time
    }
    const systemIndex = pages ? systemIndexAtTime(points, t) : undefined
    // The trail starts at the top of the seek domain — the first selected note when a selection is
    // active, so the elapsed wake measures the same span the transport plays. In page mode it can
    // only be drawn on the page the playhead is currently on; once the music moves to a later page
    // the wake restarts at that page's first onset rather than trailing off an earlier sheet.
    const domainStart = seekPointsRef.current[0]
    const startPoint = pages && domainStart?.systemIndex !== systemIndex
      ? points.find(p => p.systemIndex === systemIndex)
      : domainStart
    return {
      contentX: CARD_PAD + xAtTimeSmooth(points, t),
      startX: CARD_PAD + (startPoint?.x ?? points[0]?.x ?? 0),
      pulse: Math.exp(-(t - lastOnset) / 0.12),
      systemIndex,
    }
  }, [getPositionSec, system, pages])

  /**
   * Card-content x (the coordinate the comet renders at) → nearest onset's transport time.
   *
   * In page mode x alone is ambiguous — every page has its own x = 0 — so the caller passes the
   * page the pointer is over and the search narrows to it.
   */
  const timeAtContentX = useCallback((contentX: number, systemIndex?: number): number => {
    const x = contentX - CARD_PAD
    const raw = systemIndex === undefined
      ? timeAtX(timelineRef.current, x)
      : timeAtPageX(timelineRef.current, systemIndex, x)
    return snapToOnset(seekPointsRef.current, raw)
  }, [])

  /** Inverse of the above, for positioning at a known time. */
  const contentXAtTime = useCallback((t: number): number => CARD_PAD + xAtTimeSmooth(timelineRef.current, t), [])

  /** Scroll the cursor into view after a jump that landed off-screen. */
  const revealCursor = useCallback((t: number) => {
    const sc = scrollSync.getPrimaryScroll()
    if (!sc || sc.scrollWidth <= sc.clientWidth) return
    const x = contentXAtTime(t)
    if (x >= sc.scrollLeft + CARD_PAD && x <= sc.scrollLeft + sc.clientWidth - RIGHT_MARGIN) return
    const target = Math.max(0, Math.min(x - sc.clientWidth / 2, sc.scrollWidth - sc.clientWidth))
    scrollSync.scrollAllTo(target, true)
    suppressScrollUntil.current = performance.now() + SCROLL_COOLDOWN_MS
  }, [scrollSync, contentXAtTime])

  useEffect(() => {
    if (status !== 'playing') return

    let raf = 0
    const tick = () => {
      const sc = scrollSync.getPrimaryScroll()
      if (sc && sc.scrollWidth > sc.clientWidth) {
        if (performance.now() >= suppressScrollUntil.current) {
          const t = getPositionSec()
          const playheadX = CARD_PAD + xAtTime(timelineRef.current, t)
          const viewRight = sc.scrollLeft + sc.clientWidth

          if (playheadX > viewRight - RIGHT_MARGIN) {
            const target = Math.max(0, Math.min(playheadX - CARD_PAD, sc.scrollWidth - sc.clientWidth))
            scrollSync.scrollAllTo(target, true)
            suppressScrollUntil.current = performance.now() + SCROLL_COOLDOWN_MS
          }
        }
      }
      raf = requestAnimationFrame(tick)
    }

    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [status, scrollSync, score, getPositionSec])

  return { getPlaybackVisual, timeAtContentX, contentXAtTime, revealCursor, getHomeSec, getDomainEndSec }
}

/** Scroll back to the start when beginning a fresh play from a scrolled-away view. */
export function scrollToStartIfNeeded(scrollSync: ScrollSync): void {
  const sc = scrollSync.getPrimaryScroll()
  if (sc && sc.scrollLeft > 1) scrollSync.scrollAllTo(0, true)
}
