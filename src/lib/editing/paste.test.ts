import { describe, it, expect } from 'vitest'
import type { Measure, NoteEvent, TimeSig } from '../../types/score'
import { planPaste, decomposeBeats } from './paste'
import { measureBeatCount } from '../beats'

const TS: TimeSig = { beats: 4, beatType: 4 }

let n = 0
const note = (duration: NoteEvent['duration'], dots: 0 | 1 = 0, voice: 1 | 2 = 1): NoteEvent => ({
  id: `n${n++}`, type: 'note', duration, dots, voice, tied: false,
  pitches: [{ id: `p${n++}`, step: 'C', octave: 4, accidental: null }],
})
const rest = (duration: NoteEvent['duration']): NoteEvent => ({ id: `r${n++}`, type: 'rest', duration, dots: 0, voice: 1 })
const measures = (count: number, notes: NoteEvent[][] = []): Measure[] =>
  Array.from({ length: count }, (_, i) => ({ id: `m${i}`, number: i + 1, notes: notes[i] ?? [] }))

/** Apply a plan's APPLY_MEASURE_NOTES edit to a measure list, for assertions. */
function apply(ms: Measure[], plan: ReturnType<typeof planPaste>): Measure[] {
  if (!plan.ok) throw new Error('plan failed')
  const edit = plan.actions.find(a => a.type === 'APPLY_MEASURE_NOTES')
  if (edit?.type !== 'APPLY_MEASURE_NOTES') throw new Error('no edit')
  return ms.map(m => {
    const e = edit.edits.find(x => x.measureId === m.id)
    return e ? { ...m, notes: e.notes } : m
  })
}

describe('decomposeBeats', () => {
  it('writes a length as the longest values first', () => {
    expect(decomposeBeats(3)).toEqual([{ duration: 'half', dots: 1 }])
    expect(decomposeBeats(2.5)).toEqual([{ duration: 'half', dots: 0 }, { duration: 'eighth', dots: 0 }])
    expect(decomposeBeats(1)).toEqual([{ duration: 'quarter', dots: 0 }])
  })
})

describe('planPaste', () => {
  it('spills a two-measure copy across empty measures', () => {
    const ms = measures(4)
    const clip = [note('whole'), note('whole')]
    const out = apply(ms, planPaste({ partId: 'p', measures: ms, startIndex: 0, events: clip, globalTimeSig: TS }))
    expect(out[0].notes).toHaveLength(1)
    expect(out[1].notes).toHaveLength(1)
    expect(measureBeatCount(out[0])).toBe(4)
    expect(measureBeatCount(out[1])).toBe(4)
  })

  it('splits an event that straddles a barline into tied fragments', () => {
    const ms = measures(2, [[note('half')]])
    const plan = planPaste({ partId: 'p', measures: ms, startIndex: 0, events: [note('whole')], globalTimeSig: TS })
    if (!plan.ok) throw new Error('expected ok')
    const out = apply(ms, plan)
    // 4 beats into a bar with 2 free → half in m0, half in m1.
    expect(measureBeatCount(out[0])).toBe(4)
    expect(measureBeatCount(out[1])).toBe(2)
    const ties = plan.actions.find(a => a.type === 'ADD_TIES')
    expect(ties?.type === 'ADD_TIES' && ties.ties).toHaveLength(1)
    expect(out[0].notes[1].type === 'note' && out[0].notes[1].tied).toBe(true)
  })

  it('fills the partial tail of the start measure before crossing the barline', () => {
    const ms = measures(3, [[note('quarter')]])
    const out = apply(ms, planPaste({ partId: 'p', measures: ms, startIndex: 0, events: [note('whole'), note('whole')], globalTimeSig: TS }))
    expect(measureBeatCount(out[0])).toBe(4)
    expect(measureBeatCount(out[1])).toBe(4)
    expect(measureBeatCount(out[2])).toBe(1)
  })

  it('honours a per-measure time signature change', () => {
    const ms = measures(3)
    ms[1].timeSig = { beats: 2, beatType: 4 }
    const out = apply(ms, planPaste({ partId: 'p', measures: ms, startIndex: 0, events: [note('whole'), note('whole')], globalTimeSig: TS }))
    expect(measureBeatCount(out[1])).toBe(2)
    expect(measureBeatCount(out[2])).toBe(2)
  })

  it('fails with no-space when later content blocks the run', () => {
    const ms = measures(3, [[], [note('quarter')]])
    const plan = planPaste({ partId: 'p', measures: ms, startIndex: 0, events: [note('whole'), note('whole')], globalTimeSig: TS })
    expect(plan).toEqual({ ok: false, reason: 'no-space' })
  })

  it('treats an existing rest as blocking content', () => {
    const ms = measures(3, [[], [rest('whole')]])
    const plan = planPaste({ partId: 'p', measures: ms, startIndex: 0, events: [note('whole'), note('whole')], globalTimeSig: TS })
    expect(plan.ok).toBe(false)
  })

  it('fails with no-space when the piece runs out of measures', () => {
    const ms = measures(1)
    const plan = planPaste({ partId: 'p', measures: ms, startIndex: 0, events: [note('whole'), note('whole')], globalTimeSig: TS })
    expect(plan).toEqual({ ok: false, reason: 'no-space' })
  })

  it('lays each voice out in its own free run', () => {
    const ms = measures(2, [[note('half', 0, 1)]])
    const out = apply(ms, planPaste({
      partId: 'p', measures: ms, startIndex: 0,
      events: [note('half', 0, 1), note('whole', 0, 2)], globalTimeSig: TS,
    }))
    expect(measureBeatCount(out[0], 1)).toBe(4)
    expect(measureBeatCount(out[0], 2)).toBe(4)
    expect(out[1].notes).toHaveLength(0)
  })
})
