import { describe, it, expect } from 'vitest'
import type { Score, Part, Measure, Note, Pitch, Duration, VoiceNumber } from '../../types/score'
import { buildPlaybackTimeline, xAtTimeSmooth, type PlaybackLayout } from './timeline'
import type { MeasureGeometry, NoteGeometry } from '../vexflow/renderer'

let c = 0
const id = () => `id${c++}`
function pitch(step: Pitch['step'], octave: number): Pitch {
  return { id: id(), step, octave, accidental: null }
}
function note(nid: string, dur: Duration, voice: VoiceNumber = 1): Note {
  return { id: nid, type: 'note', pitches: [pitch('C', 4)], duration: dur, dots: 0, tied: false, voice }
}
function measure(number: number, notes: Note[]): Measure {
  return { id: id(), number, notes }
}
// 60bpm so one quarter = 1s.
function score(measures: Measure[]): Score {
  const part: Part = { id: 'p1', name: 'Part', instrument: 'piano', clef: 'treble', measures, ties: [], annotations: [] }
  return { id: 's', title: 'T', tempo: 60, globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 0, mode: 'major' }, parts: [part], tempoChanges: [] }
}
function geom(id: string, cx: number): NoteGeometry {
  return { id, type: 'note', voice: 1, x: cx, cx, leftX: cx - 5, rightX: cx + 5, y: 0 } as NoteGeometry
}
function mGeom(x: number, noteStartX: number): MeasureGeometry {
  return { x, width: 200, noteStartX }
}

describe('buildPlaybackTimeline', () => {
  it('starts at the first notehead, not at the content left edge', () => {
    const s = score([measure(1, [note('n1', 'quarter'), note('n2', 'quarter')])])
    const layout: PlaybackLayout = { measures: [mGeom(0, 60)], notes: [geom('n1', 80), geom('n2', 140)] }
    const points = buildPlaybackTimeline(s, layout)

    expect(points[0]).toEqual({ time: 0, x: 80 })
    // The cursor must not sit left of the first note and then jump forward to it.
    expect(xAtTimeSmooth(points, 0)).toBe(80)
  })

  it('places the cursor where a note would go in an empty measure, not on the barline', () => {
    const s = score([measure(1, [])])
    const layout: PlaybackLayout = { measures: [mGeom(0, 60)], notes: [] }

    expect(xAtTimeSmooth(buildPlaybackTimeline(s, layout), 0)).toBe(60)
  })

  it('glides between consecutive onsets', () => {
    const s = score([measure(1, [note('n1', 'quarter'), note('n2', 'quarter')])])
    const layout: PlaybackLayout = { measures: [mGeom(0, 60)], notes: [geom('n1', 80), geom('n2', 140)] }
    const points = buildPlaybackTimeline(s, layout)

    expect(xAtTimeSmooth(points, 0.5)).toBeCloseTo(110)   // halfway through the first quarter
    expect(xAtTimeSmooth(points, 1)).toBeCloseTo(140)
  })
})
