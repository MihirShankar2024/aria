import { describe, it, expect } from 'vitest'
import type { Score, Part, Measure, Note, Pitch, Duration, VoiceNumber } from '../../types/score'
import { buildPlaybackTimeline, xAtTimeSmooth, timeAtX, timeAtPageX, snapToOnset, systemIndexAtTime, type PlaybackTimelinePoint } from './timeline'
import type { SystemLayout } from '../vexflow/renderer'
import { r } from '../rational'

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

// VexFlow places a note at `measureX + noteStartX + Stave.padding + column.dx`, and Stave.padding
// is the global constant 12. These fixtures pick dx so the resulting absolute x matches the values
// this suite has always asserted — proving the column derivation lands in the same coordinate space
// the rendered-geometry derivation did.
const STAVE_NOTE_PADDING = 12
const NOTE_START = 60

/** A one-measure system whose columns fall at the given absolute x positions. */
function sys(onsetsAtX: Array<[onset: number, x: number]>): SystemLayout {
  return {
    measureCount: 1,
    staveWidths: [200],
    noteStartOffsets: [NOTE_START],
    usableWidths: [160],
    measureX: [0],
    totalWidth: 220,
    notePad: 24,
    columns: [{
      capacity: r(4),
      minWidth: 0,
      leftPad: 0,
      columns: onsetsAtX.map(([onset, x]) => ({ onset: r(onset), dx: x - NOTE_START - STAVE_NOTE_PADDING })),
    }],
  }
}

/** The same system with nothing engraved in it. */
const emptySys = (): SystemLayout => ({ ...sys([]), columns: [{ capacity: r(4), minWidth: 0, leftPad: 0, columns: [] }] })

describe('buildPlaybackTimeline', () => {
  it('starts at the first notehead, not at the content left edge', () => {
    const s = score([measure(1, [note('n1', 'quarter'), note('n2', 'quarter')])])
    const points = buildPlaybackTimeline(s, sys([[0, 80], [1, 140]]))

    expect(points[0]).toEqual({ time: 0, x: 80 })
    // The cursor must not sit left of the first note and then jump forward to it.
    expect(xAtTimeSmooth(points, 0)).toBe(80)
  })

  it('places the cursor where a note would go in an empty measure, not on the barline', () => {
    const s = score([measure(1, [])])

    expect(xAtTimeSmooth(buildPlaybackTimeline(s, emptySys()), 0)).toBe(60)
  })

  it('glides between consecutive onsets', () => {
    const s = score([measure(1, [note('n1', 'quarter'), note('n2', 'quarter')])])
    const points = buildPlaybackTimeline(s, sys([[0, 80], [1, 140]]))

    expect(xAtTimeSmooth(points, 0.5)).toBeCloseTo(110)   // halfway through the first quarter
    expect(xAtTimeSmooth(points, 1)).toBeCloseTo(140)
  })
})

describe('timeAtX', () => {
  const s = score([measure(1, [note('n1', 'quarter'), note('n2', 'quarter')])])
  const points = buildPlaybackTimeline(s, sys([[0, 80], [1, 140]]))

  it('inverts xAtTimeSmooth', () => {
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      expect(timeAtX(points, xAtTimeSmooth(points, t))).toBeCloseTo(t)
    }
  })

  it('clamps a scrub past either end to the first/last onset', () => {
    expect(timeAtX(points, -500)).toBe(0)
    expect(timeAtX(points, 10_000)).toBe(1)
  })

  it('returns 0 for an empty timeline', () => {
    expect(timeAtX([], 42)).toBe(0)
  })

  it('resolves a shared x to the earliest onset engraved there', () => {
    expect(timeAtX([{ time: 0, x: 80 }, { time: 2, x: 80 }], 80)).toBe(0)
    expect(timeAtX([{ time: 0, x: 60 }, { time: 1, x: 80 }, { time: 2, x: 80 }], 80)).toBe(1)
  })
})

describe('snapToOnset', () => {
  const points = [{ time: 0, x: 80 }, { time: 1, x: 140 }, { time: 3, x: 200 }]

  it('snaps to the nearest onset', () => {
    expect(snapToOnset(points, 0.4)).toBe(0)
    expect(snapToOnset(points, 0.6)).toBe(1)
    expect(snapToOnset(points, 2.4)).toBe(3)
  })

  it('clamps outside the timeline', () => {
    expect(snapToOnset(points, -5)).toBe(0)
    expect(snapToOnset(points, 99)).toBe(3)
  })

  it('takes the earlier of two equally distant onsets', () => {
    expect(snapToOnset(points, 0.5)).toBe(0)
  })

  it('returns 0 for an empty timeline', () => {
    expect(snapToOnset([], 5)).toBe(0)
  })
})

describe('page-mode timelines', () => {
  // Two pages. x is PAGE-LOCAL, so both start near zero and the sequence is not monotonic in x.
  const paged: PlaybackTimelinePoint[] = [
    { time: 0, x: 100, systemIndex: 0 },
    { time: 1, x: 300, systemIndex: 0 },
    { time: 2, x: 500, systemIndex: 0 },
    { time: 3, x: 100, systemIndex: 1 },
    { time: 4, x: 300, systemIndex: 1 },
  ]

  it('lands on the new page at its first onset, not the old page\'s right edge', () => {
    // The regression: the page-break hold used to persist THROUGH b's onset, stranding a cursor
    // locked to the first note of page 2 on the far right of page 1.
    expect(xAtTimeSmooth(paged, 3)).toBe(100)
    expect(systemIndexAtTime(paged, 3)).toBe(1)
  })

  it('holds at the end of the old page while the break is still elapsing', () => {
    expect(xAtTimeSmooth(paged, 2.4)).toBe(500)
    expect(xAtTimeSmooth(paged, 2.99)).toBe(500)
    expect(systemIndexAtTime(paged, 2.5)).toBe(0)
  })

  it('never sweeps backwards across a break', () => {
    for (let t = 2; t <= 2.99; t += 0.1) expect(xAtTimeSmooth(paged, t)).toBe(500)
  })

  it('still interpolates smoothly WITHIN a page', () => {
    expect(xAtTimeSmooth(paged, 0.5)).toBeCloseTo(200)
    expect(xAtTimeSmooth(paged, 3.5)).toBeCloseTo(200)
  })

  it('scrubs against the page under the pointer, not the whole score', () => {
    // x=300 exists on both pages; only the page tells them apart.
    expect(timeAtPageX(paged, 0, 300)).toBeCloseTo(1)
    expect(timeAtPageX(paged, 1, 300)).toBeCloseTo(4)
  })

  it('clamps to a page\'s own ends', () => {
    expect(timeAtPageX(paged, 1, 0)).toBeCloseTo(3)     // left of page 2's first note
    expect(timeAtPageX(paged, 1, 9999)).toBeCloseTo(4)  // past its last
  })

  it('reports no page for a scroll-mode timeline', () => {
    expect(systemIndexAtTime([{ time: 0, x: 10 }], 0)).toBeUndefined()
  })
})
