import { describe, it, expect } from 'vitest'
import type { Measure, Note, NoteEvent, TimeSig } from '../../types/score'
import { notate, readBeatEvents, fromUnits } from './notate'
import type { BeatEvent } from './types'
import { measureBeatCount } from '../beats'

const C = { fifths: 0, mode: 'major' as const }
const T44: TimeSig = { beats: 4, beatType: 4 }

const emptyBars = (n: number, ts?: TimeSig): Measure[] =>
  Array.from({ length: n }, (_, i) => ({ id: `m${i}`, number: i + 1, notes: [], ...(i === 0 && ts ? { timeSig: ts } : {}) }))

// onset/length in sixteenth units for terse fixtures
const ev = (onset: number, length: number, midi: number): BeatEvent =>
  ({ onset: fromUnits(onset), length: fromUnits(length), pitches: [{ midi }] })

const SHORT = { whole: 'w', half: 'h', quarter: 'q', eighth: '8', sixteenth: '16' } as const
const bar = (notes: NoteEvent[]) =>
  notes.map(n => (n.type === 'rest' ? 'r' : '') + SHORT[n.duration] + (n.dots ? '.' : '') +
    (n.type === 'note' ? ':' + n.pitches.map(p => p.step + (p.accidental === 'sharp' ? '#' : p.accidental === 'flat' ? 'b' : p.accidental === 'natural' ? 'n' : '') + p.octave).join('+') + (n.tied ? '~' : '') : '')).join(' ')

describe('notate', () => {
  it('writes a simple bar of quarters and fills the remainder with canonical rests', () => {
    const res = notate({ events: [ev(0, 4, 60), ev(4, 4, 62)], measures: emptyBars(2), startIndex: 0, globalTimeSig: T44, globalKeySig: C, idSeed: 's' })
    expect(res.lastIndex).toBe(0)
    expect(bar(res.perMeasure.get(0)!)).toBe('q:C4 q:D4 rh')
  })

  it('splits across the barline with a tie (spec: beat 4 for 1.5 beats)', () => {
    const res = notate({ events: [ev(12, 6, 67)], measures: emptyBars(2), startIndex: 0, globalTimeSig: T44, globalKeySig: C, idSeed: 's' })
    expect(bar(res.perMeasure.get(0)!)).toBe('rh rq q:G4~')
    expect(bar(res.perMeasure.get(1)!)).toBe('8:G4 r8 rq rh')
    expect(res.ties).toHaveLength(1)
    const [first] = res.perMeasure.get(0)!.filter(n => n.type === 'note') as Note[]
    expect(res.ties[0].from).toEqual({ note: first.id, pitch: first.pitches[0].id })
  })

  it('mid-bar gaps become rests that reveal the beat', () => {
    const res = notate({ events: [ev(0, 2, 60), ev(10, 2, 62)], measures: emptyBars(1), startIndex: 0, globalTimeSig: T44, globalKeySig: C, idSeed: 's' })
    expect(bar(res.perMeasure.get(0)!)).toBe('8:C4 r8 rq r8 8:D4 rq')
  })

  it('reports bars needed past the end of the part', () => {
    const res = notate({ events: [ev(0, 40, 60)], measures: emptyBars(1), startIndex: 0, globalTimeSig: T44, globalKeySig: C, idSeed: 's' })
    expect(res.lastIndex).toBe(2)
    for (const m of [0, 1, 2]) expect(measureBeatCount({ id: '', number: 1, notes: res.perMeasure.get(m)! })).toBe(4)
  })

  it('accidental memory: carried within the bar, reset at the barline, not re-written on tie continuations', () => {
    const res = notate({ events: [ev(0, 4, 66), ev(4, 4, 66), ev(8, 12, 66), ev(4 + 16, 4, 66)], measures: emptyBars(2), startIndex: 0, globalTimeSig: T44, globalKeySig: C, idSeed: 's' })
    expect(bar(res.perMeasure.get(0)!)).toBe('q:F#4 q:F4 h:F4~')
    expect(bar(res.perMeasure.get(1)!)).toBe('q:F4 q:F#4 rh')
  })

  it('6/8: compound beats', () => {
    const T68 = { beats: 6, beatType: 8 }
    const res = notate({ events: [ev(0, 6, 60), ev(6, 6, 62)], measures: emptyBars(1, T68), startIndex: 0, globalTimeSig: T44, globalKeySig: C, idSeed: 's' })
    expect(bar(res.perMeasure.get(0)!)).toBe('q.:C4 q.:D4')
  })

  it('a head before the origin is kept and the melody starts after it', () => {
    const head: NoteEvent[] = [{ id: 'h1', type: 'note', pitches: [{ id: 'hp', step: 'E', octave: 4, accidental: null }], duration: 'half', dots: 0, tied: false, voice: 1 }]
    const res = notate({ events: [ev(0, 8, 65)], measures: emptyBars(1), startIndex: 0, head, globalTimeSig: T44, globalKeySig: C, idSeed: 's' })
    expect(bar(res.perMeasure.get(0)!)).toBe('h:E4 h:F4')
    expect(res.perMeasure.get(0)![0].id).toBe('h1')
  })

  it('kept identity rides the first piece', () => {
    const e: BeatEvent = { ...ev(12, 8, 60), keep: { id: 'orig', articulations: [{ type: 'accent' }] }, pitches: [{ midi: 60, id: 'origP' }] }
    const res = notate({ events: [e], measures: emptyBars(2), startIndex: 0, globalTimeSig: T44, globalKeySig: C, idSeed: 's' })
    const first = res.perMeasure.get(0)!.find(n => n.type === 'note') as Note
    expect(first.id).toBe('orig')
    expect(first.pitches[0].id).toBe('origP')
    expect(first.articulations).toEqual([{ type: 'accent' }])
    const second = res.perMeasure.get(1)!.find(n => n.type === 'note') as Note
    expect(second.articulations).toBeUndefined()
  })
})

describe('readBeatEvents', () => {
  it('round-trips notate output: tie chains merge back, rests become gaps, pitch survives', () => {
    const input = [ev(0, 4, 60), ev(6, 12, 66), ev(24, 2, 70)]
    const res = notate({ events: input, measures: emptyBars(2), startIndex: 0, globalTimeSig: T44, globalKeySig: C, idSeed: 's' })
    const measures: Measure[] = [0, 1].map(i => ({ id: `m${i}`, number: i + 1, notes: res.perMeasure.get(i)! }))
    const back = readBeatEvents({ measures, ties: res.ties, globalTimeSig: T44, globalKeySig: C })
    expect(back.events.map(e => [e.onset, e.length, e.pitches[0].midi])).toEqual(
      input.map(e => [e.onset, e.length, e.pitches[0].midi]))
    expect(back.endUnits).toBe(26)
  })
})
