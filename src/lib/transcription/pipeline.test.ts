import { describe, it, expect } from 'vitest'
import type { PitchEvent } from '../../types/audio'
import { transcribe, buildPreviewScore, previewToEvents, bestOctaveShift, legatoGroups, legatoTies } from './pipeline'
import { getInstrument } from '../instruments'
import { toUnits, fromUnits } from './notate'
import type { BeatEvent } from './types'

const T44 = { beats: 4, beatType: 4 }
const C = { fifths: 0, mode: 'major' as const }
const settings = { tempo: 120, timeSig: T44, keySig: C, grid: 1 as const }

// A sung C-major scale in quarters at 120 bpm after a 2 s count-in: jittered, slightly flat,
// with one vibrato sliver — the end-to-end fixture the popup sees from the worker.
const scale: PitchEvent[] = [60, 62, 64, 65, 67, 69, 71, 72].flatMap((midi, i) => {
  const t = 2 + i * 0.5 + (i % 2 ? 0.03 : -0.02)
  const base = { midiNote: midi, amplitude: 0.8, cents: -30 }
  return i === 4
    ? [{ ...base, startTime: t, endTime: t + 0.2 }, { ...base, midiNote: 68, startTime: t + 0.22, endTime: t + 0.27 }, { ...base, startTime: t + 0.28, endTime: t + 0.46 }]
    : [{ ...base, startTime: t, endTime: t + 0.46 }]
})

describe('transcription pipeline', () => {
  it('detections → BeatEvents: a scale in quarters on the beat', () => {
    const { events, scoreStartSec } = transcribe(scale, 2, settings)
    expect(events.map(e => [toUnits(e.onset), toUnits(e.length), e.pitches[0].midi])).toEqual(
      [60, 62, 64, 65, 67, 69, 71, 72].map((m, i) => [i * 4, 4, m]))
    expect(scoreStartSec).toBeCloseTo(1.98)   // the first attack (sung 20 ms early)
  })

  it('without a click, beat 1 is the first onset', () => {
    const { events } = transcribe(scale, null, settings)
    expect(toUnits(events[0].onset)).toBe(0)
  })

  it('a late start is trimmed: the first note lands on beat 1 and A/B alignment follows it', () => {
    const late = scale.map(e => ({ ...e, startTime: e.startTime + 1.25, endTime: e.endTime + 1.25 }))
    const t = transcribe(late, 2, settings)
    expect(toUnits(t.events[0].onset)).toBe(0)
    expect(t.events.map(e => toUnits(e.onset))).toEqual([0, 4, 8, 12, 16, 20, 24, 28])
    expect(t.scoreStartSec).toBeCloseTo(3.23)   // the first attack (sung 20 ms early)
  })

  it('preview score round-trips back to the same events', () => {
    const { events } = transcribe(scale, 2, settings)
    const score = buildPreviewScore(events, { tempo: 120, timeSig: T44, keySig: C, instrument: 'piano', clef: 'treble', seed: 'pv' })
    expect(score.parts[0].measures).toHaveLength(2)
    const back = previewToEvents(score)
    expect(back.map(e => [toUnits(e.onset), toUnits(e.length), e.pitches[0].midi])).toEqual(
      events.map(e => [toUnits(e.onset), toUnits(e.length), e.pitches[0].midi]))
  })

  it('an empty take gives one empty bar', () => {
    const score = buildPreviewScore([], { tempo: 120, timeSig: T44, keySig: C, instrument: 'piano', clef: 'treble', seed: 'pv' })
    expect(score.parts[0].measures).toHaveLength(1)
  })

  it('does not write legato slurs onto the preview; the helper still finds the group', () => {
    const events: BeatEvent[] = [
      { onset: fromUnits(0), length: fromUnits(4), pitches: [{ midi: 60 }] },
      { onset: fromUnits(4), length: fromUnits(4), pitches: [{ midi: 62 }], slurredIn: true },
      { onset: fromUnits(8), length: fromUnits(4), pitches: [{ midi: 64 }], slurredIn: true },
    ]
    const score = buildPreviewScore(events, { tempo: 120, timeSig: T44, keySig: C, instrument: 'piano', clef: 'treble', seed: 'pv' })
    expect(score.parts[0].ties?.some(t => t.id.startsWith('legato:'))).toBeFalsy()
    expect(legatoGroups(events)).toEqual([{ fromEventIndex: 0, toEventIndex: 2 }])
    const [mark] = legatoTies(events, score)
    expect(mark.id).toBe('legato:0-2')
    expect(mark.from).toEqual({ note: 'pv:e0.0', pitch: 'pv:e0.0.p0' })
    expect(mark.to).toEqual({ note: 'pv:e2.0', pitch: 'pv:e2.0.p0' })
  })
})

const ev = (onset: number, length: number, flags: Partial<BeatEvent> = {}): BeatEvent =>
  ({ onset: fromUnits(onset), length: fromUnits(length), pitches: [{ midi: 60 }], ...flags })

describe('legatoGroups', () => {
  it('joins a contiguous run whose later notes were slurred in, and stops at a reattack or a gap', () => {
    expect(legatoGroups([
      ev(0, 4),
      ev(4, 4, { slurredIn: true }),
      ev(8, 4, { slurredIn: true }),
    ])).toEqual([{ fromEventIndex: 0, toEventIndex: 2 }])

    expect(legatoGroups([
      ev(0, 4),
      ev(4, 4, { slurredIn: true }),
      ev(8, 4, { slurredIn: true, reattack: true }),
    ])).toEqual([{ fromEventIndex: 0, toEventIndex: 1 }])

    expect(legatoGroups([
      ev(0, 4),
      ev(4, 4, { slurredIn: true }),
      ev(10, 4, { slurredIn: true }),
    ])).toEqual([{ fromEventIndex: 0, toEventIndex: 1 }])

    expect(legatoGroups([
      ev(0, 4),
      ev(8, 4, { slurredIn: true }),
    ])).toEqual([])
  })

  it('a split note\'s legato slur runs from the first piece to the last piece of the end event', () => {
    const events: BeatEvent[] = [
      { onset: fromUnits(12), length: fromUnits(6), pitches: [{ midi: 67 }] },
      { onset: fromUnits(18), length: fromUnits(4), pitches: [{ midi: 69 }], slurredIn: true },
    ]
    const score = buildPreviewScore(events, { tempo: 120, timeSig: T44, keySig: C, instrument: 'piano', clef: 'treble', seed: 'pv' })
    expect(legatoGroups(events)).toEqual([{ fromEventIndex: 0, toEventIndex: 1 }])
    const [mark] = legatoTies(events, score)
    expect(mark.from.note).toBe('pv:e0.0')
    expect(mark.to.note).toBe('pv:e1.0')
    expect(score.parts[0].ties?.some(t => t.from.note === 'pv:e0.0' && t.to.note === 'pv:e0.1')).toBe(true)
  })
})

describe('bestOctaveShift', () => {
  const trumpet = getInstrument('trumpet_bb')   // comfortable G3–G5 concert
  const piano = getInstrument('piano')
  const lowHum = [43, 45, 47, 48, 50]            // G2–D3: a low male hum

  it('moves a low hum up into the trumpet\'s comfortable range', () => {
    expect(bestOctaveShift(lowHum, trumpet)).toBe(1)
  })
  it('leaves a take that already fits where it was sung', () => {
    expect(bestOctaveShift([67, 69, 71, 72], trumpet)).toBe(0)
    expect(bestOctaveShift(lowHum, piano)).toBe(0)
  })
  it('brings a high line down', () => {
    expect(bestOctaveShift([84, 86, 88, 89], trumpet)).toBe(-1)
  })
  it('empty input → no shift', () => {
    expect(bestOctaveShift([], trumpet)).toBe(0)
  })
})

describe('transcribe — octave', () => {
  const trumpet = getInstrument('trumpet_bb')
  const low = scale.map(e => ({ ...e, midiNote: e.midiNote - 24 }))   // two octaves down
  it('applies the automatic shift and reports it', () => {
    const t = transcribe(low, 2, { ...settings, range: trumpet })
    expect(t.autoOctaves).toBe(2)
    expect(t.events[0].pitches[0].midi).toBe(60)
  })
  it('the user adjustment stacks on top of the automatic shift', () => {
    const t = transcribe(low, 2, { ...settings, range: trumpet, octaveAdjust: -1 })
    expect(t.autoOctaves).toBe(2)
    expect(t.events[0].pitches[0].midi).toBe(48)
  })
})
