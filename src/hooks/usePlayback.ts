import { useState, useCallback, useRef } from 'react'
import type { Score } from '../types/score'
import type { PlaybackStatus } from '../types/audio'
import { buildAndPlayScore, pausePlayback, resumePlayback, stopPlayback, seekTo, getTransportSec } from '../lib/audio/playback'
import { hasSoundingContent } from '../lib/playback/schedule'

interface UsePlaybackOptions {
  /** Where the cursor parks on reset and after running off the end — the start of the seek domain
   *  (first note, or first selected note). Read lazily so it can follow the selection. */
  getHomeSec: () => number
}

/**
 * The transport and its cursor. The cursor is a persistent position that exists whether or not
 * anything is sounding: while playing it IS the Tone transport, otherwise it's `cursorRef`, and
 * `getPositionSec` hides the difference from every consumer.
 *
 * Position never lives in React state — it moves every frame. `cursorVersion` bumps only on
 * discrete jumps (seek, pause, reset) for the few consumers that need a re-render.
 */
export function usePlayback({ getHomeSec }: UsePlaybackOptions) {
  const [status, setStatus] = useState<PlaybackStatus>('paused')
  // Mirror of status so the memoized callbacks read the current value without
  // re-subscribing on every change.
  const statusRef = useRef<PlaybackStatus>('paused')
  const set = useCallback((s: PlaybackStatus) => { statusRef.current = s; setStatus(s) }, [])

  const cursorRef = useRef(0)
  const [cursorVersion, setCursorVersion] = useState(0)
  // True between beginScrub/endScrub: status stays 'playing' but the transport is parked, so the
  // cursor (not the transport) is the live position.
  const scrubbingRef = useRef(false)

  const moveCursor = useCallback((sec: number, notify = true) => {
    cursorRef.current = Math.max(0, sec)
    if (notify) setCursorVersion(v => v + 1)
  }, [])

  const getPositionSec = useCallback(
    () => (statusRef.current === 'playing' && !scrubbingRef.current ? getTransportSec() : cursorRef.current),
    [],
  )

  // Start (or resume) from wherever the cursor is parked. The schedule is rebuilt every time, so a
  // score edit made while paused is picked up on the next play.
  const play = useCallback(async (score: Score, selectedNoteIds?: Set<string>, partVolumes?: Record<string, number>) => {
    if (statusRef.current === 'playing') return
    // An empty score has nothing to track, so stay paused rather than flashing 'playing'.
    if (!hasSoundingContent(score)) return
    set('playing')
    await buildAndPlayScore(score, () => {
      // Ran off the end: halt and park back at the top of the domain.
      stopPlayback()
      moveCursor(getHomeSec())
      set('paused')
    }, selectedNoteIds, partVolumes, cursorRef.current)
  }, [set, moveCursor, getHomeSec])

  // Halt playback, holding the cursor exactly where it stopped (no snapping).
  const pause = useCallback(() => {
    if (statusRef.current !== 'playing') return
    if (!scrubbingRef.current) moveCursor(getTransportSec())
    scrubbingRef.current = false
    pausePlayback()
    set('paused')
  }, [set, moveCursor])

  // Jump the cursor. While playing, the transport follows without rebuilding the schedule.
  const seek = useCallback((sec: number) => {
    moveCursor(sec)
    if (statusRef.current === 'playing' && !scrubbingRef.current) seekTo(cursorRef.current)
  }, [moveCursor])

  // ── Scrubbing ───────────────────────────────────────────────────────────────
  // Dragging the cursor while playing keeps the transport "playing" but silences it for the
  // duration of the drag, then resumes from wherever it was dropped.
  const beginScrub = useCallback(() => {
    scrubbingRef.current = true
    if (statusRef.current === 'playing') {
      moveCursor(getTransportSec(), false)
      pausePlayback()
    }
  }, [moveCursor])

  const scrubTo = useCallback((sec: number) => {
    moveCursor(sec, false)
  }, [moveCursor])

  const endScrub = useCallback((sec: number) => {
    moveCursor(sec)
    scrubbingRef.current = false
    if (statusRef.current === 'playing') {
      seekTo(cursorRef.current)
      resumePlayback()
    }
  }, [moveCursor])

  // Rewind to the top of the domain and stop.
  const reset = useCallback(() => {
    stopPlayback()
    scrubbingRef.current = false
    moveCursor(getHomeSec())
    set('paused')
  }, [set, moveCursor, getHomeSec])

  return { status, cursorVersion, play, pause, seek, reset, getPositionSec, beginScrub, scrubTo, endScrub }
}
