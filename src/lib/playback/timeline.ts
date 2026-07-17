import type { Score, NoteEvent, Tuplet } from '../../types/score'
import type { MeasureGeometry, NoteGeometry } from '../vexflow/renderer'
import { effectiveTimeSigAt, eventBeats, measureCapacity } from '../beats'

export interface PlaybackLayout {
  measures: MeasureGeometry[]
  notes: NoteGeometry[]
}

export interface PlaybackTimelinePoint {
  time: number
  x: number
}

function getEffectiveTempo(score: Score, measureNumber: number): number {
  let tempo = score.tempo
  for (const tc of score.tempoChanges) {
    if (tc.measureNumber <= measureNumber) tempo = tc.tempo
    else break
  }
  return tempo
}

// Sounded seconds for an event, including any tuplet scaling (tuplet members sound shorter
// than their written value, so the timeline must use the scaled beat count).
function eventDurationSeconds(event: NoteEvent, tempo: number, tuplets?: Tuplet[]): number {
  return eventBeats(event, tuplets) * (60 / tempo)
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
      const span = b.time - a.time
      return span > 0 ? a.x + (b.x - a.x) * ((t - a.time) / span) : b.x
    }
  }
  return points[points.length - 1].x
}

/**
 * Build a time → x timeline from the first part's rhythm and rendered note positions.
 * Measure widths are system-aligned, so any staff's geometry works.
 */
export function buildPlaybackTimeline(score: Score, layout: PlaybackLayout): PlaybackTimelinePoint[] {
  const part = score.parts[0]
  if (!part) return []

  const noteById = new Map(layout.notes.map(n => [n.id, n]))
  const measureCount = Math.max(...score.parts.map(p => p.measures.length))
  // No seed point at x=0: the first onset is already at time 0, and a seed there would park the
  // cursor at the card's left edge (left of the clef) for the opening frame, then snap it forward
  // to the first notehead. The first real point IS the start.
  const points: PlaybackTimelinePoint[] = []
  let absTime = 0

  for (let mIdx = 0; mIdx < measureCount; mIdx++) {
    const timeSig = effectiveTimeSigAt(score.parts[0]?.measures ?? [], mIdx, score.globalTimeSig)
    const measure = part.measures[mIdx]
    const measureNum = measure?.number ?? (mIdx + 1)
    const tempo = getEffectiveTempo(score, measureNum)
    const measureGeom = layout.measures[mIdx]
    // For a measure with nothing engraved, sit where a note would be (past the clef/key/time sig)
    // rather than on the barline, so entering an empty bar doesn't lurch the cursor backwards.
    const fallbackX = measureGeom?.noteStartX ?? measureGeom?.x ?? 0

    // Quarter-note beats per bar (NOT timeSig.beats — that's the numerator, eighths in 6/8).
    const measureDuration = measureCapacity(timeSig) * (60 / tempo)
    const measureStart = absTime
    if (measure && measure.notes.length > 0) {
      // The playhead is a single cursor, but voices are independent timelines that each
      // restart at the barline (mirroring the audio scheduler). Walking measure.notes
      // linearly would sum BOTH voices and over-advance — fatal for true polyrhythms.
      // Track one voice's onsets (voices stack vertically at the same x, so one suffices)
      // from measureStart, keeping the time→x points monotonic for xAtTime.
      const primaryVoice = ([1, 2] as const).find(v => measure.notes.some(n => n.voice === v)) ?? 1
      let voiceTime = measureStart
      for (const event of measure.notes) {
        if (event.voice !== primaryVoice) continue
        const geom = noteById.get(event.id)
        points.push({ time: voiceTime, x: geom?.cx ?? fallbackX })
        voiceTime += eventDurationSeconds(event, tempo, measure.tuplets)
      }
    } else {
      points.push({ time: measureStart, x: fallbackX })
    }
    // Always snap to the barline so parts/voices stay aligned regardless of fill.
    absTime = measureStart + measureDuration
  }

  return points
}
