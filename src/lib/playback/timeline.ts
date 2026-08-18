import type { Score } from '../../types/score'
import type { SystemLayout } from '../vexflow/renderer'
import { effectiveTimeSigAt, measureCapacity } from '../beats'
import { toFloat } from '../rational'

/**
 * The constant gap VexFlow inserts between a stave's note-start and tick-context x = 0
 * (`Metrics.get('Stave.padding')`). It is global, so it applies identically to every staff.
 */
const STAVE_NOTE_PADDING = 12

export interface PlaybackTimelinePoint {
  time: number
  x: number
  /**
   * Which page this onset is engraved on (page mode only; absent in scroll mode, where one endless
   * system means x alone locates the playhead). In page mode `x` is PAGE-LOCAL, so the pair
   * `(systemIndex, x)` is the full address — the comet needs both to know which sheet to draw on.
   */
  systemIndex?: number
}

function getEffectiveTempo(score: Score, measureNumber: number): number {
  let tempo = score.tempo
  for (const tc of score.tempoChanges) {
    if (tc.measureNumber <= measureNumber) tempo = tc.tempo
    else break
  }
  return tempo
}

/** Map transport time (seconds) to a horizontal scroll x using the last event at/before t. */
export function xAtTime(points: PlaybackTimelinePoint[], t: number): number {
  let x = 0
  for (const p of points) {
    if (p.time > t) break
    x = p.x
  }
  return x
}

/**
 * Like `xAtTime`, but linearly interpolates x between the surrounding onsets so a playhead
 * glides continuously instead of jumping note-to-note. Because consecutive points are spaced
 * by each note's duration (time) and engraved position (x), the resulting speed automatically
 * tracks how densely a measure is packed.
 */
export function xAtTimeSmooth(points: PlaybackTimelinePoint[], t: number): number {
  if (points.length === 0) return 0
  if (t <= points[0].time) return points[0].x
  for (let i = 1; i < points.length; i++) {
    if (points[i].time >= t) {
      const a = points[i - 1]
      const b = points[i]
      // Straddling a page break: x is page-local, so gliding from a to b would sweep the playhead
      // BACKWARDS across the old page. Hold it at the end of the line it is still on — but only
      // until b actually sounds. At b's own onset the playhead belongs to b, at b's x; returning
      // a.x there would strand it on the far right of the previous page.
      if (a.systemIndex !== b.systemIndex) return t >= b.time ? b.x : a.x
      const span = b.time - a.time
      return span > 0 ? a.x + (b.x - a.x) * ((t - a.time) / span) : b.x
    }
  }
  return points[points.length - 1].x
}

/** Which page the playhead is on at `t` — the page of the last onset at or before it. */
export function systemIndexAtTime(points: PlaybackTimelinePoint[], t: number): number | undefined {
  if (points.length === 0) return undefined
  let index = points[0].systemIndex
  for (const p of points) {
    if (p.time > t) break
    index = p.systemIndex
  }
  return index
}

/**
 * Page-mode scrubbing: an x on a KNOWN page back to transport time.
 *
 * Page-local x is not monotonic across the score (it resets on every page), so the plain `timeAtX`
 * scan would be meaningless. Narrowing to one page restores monotonicity and lets the same
 * interpolation do the work.
 */
export function timeAtPageX(points: PlaybackTimelinePoint[], systemIndex: number, x: number): number {
  const onPage = points.filter(p => p.systemIndex === systemIndex)
  return onPage.length ? timeAtX(onPage, x) : timeAtX(points, x)
}

/**
 * Inverse of `xAtTimeSmooth`: map an engraved x back to transport time, interpolating between the
 * surrounding onsets. Points are monotonic non-decreasing in both axes (they follow engraved order),
 * so a forward scan mirrors the time→x walk exactly. Out-of-range x clamps to the first/last onset,
 * which is what a scrub past either end of the music should do.
 */
export function timeAtX(points: PlaybackTimelinePoint[], x: number): number {
  if (points.length === 0) return 0
  if (x <= points[0].x) return points[0].time
  for (let i = 1; i < points.length; i++) {
    if (points[i].x >= x) {
      const a = points[i - 1]
      const b = points[i]
      const span = b.x - a.x
      // Coincident x (several onsets engraved at the same place — empty-measure fallbacks all sit
      // on `noteStartX`) collapses to the earliest of them, matching the `x <= points[0].x` clamp.
      return span > 0 ? a.time + (b.time - a.time) * ((x - a.x) / span) : a.time
    }
  }
  return points[points.length - 1].time
}

/** Nearest onset time to `t`. The single snap primitive behind drag- and click-to-seek. */
export function snapToOnset(points: PlaybackTimelinePoint[], t: number): number {
  if (points.length === 0) return 0
  let best = points[0].time
  let bestDist = Math.abs(t - best)
  for (const p of points) {
    const d = Math.abs(t - p.time)
    // Strict `<` keeps the earliest of equally-distant onsets, so a snap is deterministic.
    if (d < bestDist) { best = p.time; bestDist = d }
    // Points are sorted by time: once we start moving away, no later point can be closer.
    else if (p.time > t) break
  }
  return best
}

/**
 * Build a transport-time → engraved-x timeline directly from the system's shared column table.
 *
 * The column table IS a time→x map: every column is an exact onset with an x that every staff
 * agrees on. So the timeline covers EVERY part's and voice's onsets, which is what
 * `usePlaybackScroll` has always wanted — it takes onsets from the sounding schedule (all parts,
 * both voices) and x from here.
 *
 * This replaces two hacks that only worked because nothing better was available: reading rhythm
 * from `score.parts[0]` alone, and picking a single "primary voice" per measure to keep the points
 * monotonic. Columns are already a merged, monotonic time axis, so neither is needed.
 *
 * Bar durations come from the column table's own capacity, not from a re-walk of part 0's meter, so
 * a bar can never be timed against one meter while being engraved against another.
 *
 * Absolute x needs no rendered geometry at all. VexFlow places a note at
 * `tickContext.getX() + stave.getNoteStartX() + Stave.padding`, and both the measure's x and its
 * note-start are system-wide, so the column's dx pins it exactly.
 */
export function buildPlaybackTimeline(score: Score, sys: SystemLayout): PlaybackTimelinePoint[] {
  return appendSystemPoints([], score, sys, { measureOffset: 0, startTime: 0 }).points
}

/**
 * The paged counterpart: one timeline spanning every page, with each onset tagged by the page it
 * sits on and its x measured from that page's left edge.
 *
 * Time is continuous across the break — a page boundary is a visual event, not a musical one — so
 * each system picks up where the previous one left off.
 */
export function buildPagedPlaybackTimeline(
  score: Score,
  pages: { start: number; layout: SystemLayout }[],
): PlaybackTimelinePoint[] {
  let points: PlaybackTimelinePoint[] = []
  let startTime = 0
  pages.forEach((page, systemIndex) => {
    const built = appendSystemPoints(points, score, page.layout, {
      measureOffset: page.start,
      startTime,
      systemIndex,
    })
    points = built.points
    startTime = built.endTime
  })
  return points
}

/**
 * Walk one system's column table into timeline points. `measureOffset` maps system-local measure
 * indices back onto the score (for tempo lookup), and `startTime` is the transport time the system
 * begins at — both are identities in the single-system scroll-mode case.
 */
function appendSystemPoints(
  points: PlaybackTimelinePoint[],
  score: Score,
  sys: SystemLayout,
  opts: { measureOffset: number; startTime: number; systemIndex?: number },
): { points: PlaybackTimelinePoint[]; endTime: number } {
  const allMeasures = score.parts[0]?.measures ?? []
  const measures = opts.measureOffset ? allMeasures.slice(opts.measureOffset) : allMeasures
  let absTime = opts.startTime

  for (let mIdx = 0; mIdx < sys.measureCount; mIdx++) {
    const tempo = getEffectiveTempo(score, measures[mIdx]?.number ?? opts.measureOffset + mIdx + 1)
    const secPerBeat = 60 / tempo
    // Absolute x of this measure's note-start. `Stave.padding` is the constant VexFlow inserts
    // between the note-start and tick-context zero (node_modules/vexflow .../note.js).
    const noteStartX = sys.measureX[mIdx] + sys.noteStartOffsets[mIdx]
    const table = sys.columns[mIdx]

    if (!table || table.columns.length === 0) {
      // Nothing engraved here: sit where a note would be (past the clef/key/time sig) rather than
      // on the barline, so entering an empty bar doesn't lurch the cursor backwards.
      points.push({ time: absTime, x: noteStartX, systemIndex: opts.systemIndex })
    } else {
      for (const col of table.columns) {
        // Anchor on the notehead's left edge — its attack point, and the line a stem is drawn on —
        // so the playhead rides the stem instead of bisecting the head.
        points.push({
          time: absTime + toFloat(col.onset) * secPerBeat,
          x: noteStartX + STAVE_NOTE_PADDING + col.dx,
          systemIndex: opts.systemIndex,
        })
      }
    }
    // Always snap to the barline so parts and voices stay aligned regardless of fill. Capacity is
    // in quarter-note beats (NOT timeSig.beats, which is the numerator — eighths in 6/8).
    const capacity = table && table.capacity.num > 0
      ? toFloat(table.capacity)
      : measureCapacity(effectiveTimeSigAt(measures, mIdx, score.globalTimeSig))
    absTime += capacity * secPerBeat
  }

  return { points, endTime: absTime }
}
