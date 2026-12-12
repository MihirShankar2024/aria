import { describe, it, expect } from 'vitest'
import type { Measure, Note, NoteEvent, Part, Pitch, Score } from '../../types/score'
import { scoreReducer } from '../../state/scoreReducer'
import { planRippleInsert } from './ripple'
import { fromUnits } from './notate'
import type { BeatEvent } from './types'

let n = 0
const q = (step: Pitch['step'], dur: Note['duration'] = 'quarter', id = `n${n++}`): Note =>
  ({ id, type: 'note', pitches: [{ id: `${id}p`, step, octave: 4, accidental: null }], duration: dur, dots: 0, tied: false, voice: 1 })
const bar = (i: number, notes: NoteEvent[]): Measure => ({ id: `m${i}`, number: i + 1, notes })
const part = (id: string, measures: Measure[], ties: Part['ties'] = []): Part =>
  ({ id, name: id, instrument: 'piano', clef: 'treble', measures, ties, annotations: [] })
const scoreOf = (...parts: Part[]): Score =>
  ({ id: 's', title: 'T', tempo: 100, globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 0, mode: 'major' }, parts, tempoChanges: [] })
const melody = (...spec: [number, number, number][]): BeatEvent[] =>
  spec.map(([onset, len, midi]) => ({ onset: fromUnits(onset), length: fromUnits(len), pitches: [{ midi }] }))
const emptyBar = (i: number) => bar(i, [{ id: `r${i}`, type: 'rest', duration: 'whole', dots: 0, voice: 1 }])

const SHORT = { whole: 'w', half: 'h', quarter: 'q', eighth: '8', sixteenth: '16' } as const
const show = (m: Measure) => m.notes.map(e => (e.type === 'rest' ? 'r' + SHORT[e.duration] : SHORT[e.duration] + (e.dots ? '.' : '') + ':' + e.pitches[0].step + (e.tied ? '~' : ''))).join(' ')
const apply = (s: Score, actions: import('../../state/actions').ScoreAction[]) => actions.reduce(scoreReducer, s)

describe('planRippleInsert', () => {
  it('pushes later notes along and re-bars them; adds bars to every part', () => {
    const s = scoreOf(
      part('p1', [bar(0, [q('C'), q('D'), q('E'), q('F')]), bar(1, [q('G'), q('A'), q('B'), q('C')])]),
      part('p2', [emptyBar(0), emptyBar(1)]),
    )
    const plan = planRippleInsert({ score: s, partId: 'p1', measureIndex: 0, gapIndex: 2, events: melody([0, 4, 65], [4, 4, 67]), seed: 'x' })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    const out = apply(s, plan.actions)
    expect(out.parts[0].measures.map(show)).toEqual(['q:C q:D q:F q:G', 'q:E q:F q:G q:A', 'q:B q:C rh'])
    expect(out.parts[1].measures).toHaveLength(3)
    expect(plan.insertedNoteIds).toHaveLength(2)
  })

  it('kept notes retain their ids (so slurs on them survive)', () => {
    const e = q('E', 'quarter', 'keepE'); const f = q('F', 'quarter', 'keepF')
    const slur = { id: 'slur', from: { note: 'keepE', pitch: 'keepEp' }, to: { note: 'keepF', pitch: 'keepFp' } }
    const s = scoreOf(part('p1', [bar(0, [q('C'), q('D'), e, f])], [slur]))
    const plan = planRippleInsert({ score: s, partId: 'p1', measureIndex: 0, gapIndex: 2, events: melody([0, 4, 67]), seed: 'x' })
    if (!plan.ok) throw new Error(plan.reason)
    const out = apply(s, plan.actions)
    const ids = out.parts[0].measures.flatMap(m => m.notes.map(x => x.id))
    expect(ids).toContain('keepE')
    expect(ids).toContain('keepF')
    expect(out.parts[0].ties).toContainEqual(slur)
  })

  it('a half-beat melody shifts the tail off the beat: tail notes split and tie across beats', () => {
    const s = scoreOf(part('p1', [bar(0, [q('C'), q('D'), q('E'), q('F')]), emptyBar(1)]))
    const plan = planRippleInsert({ score: s, partId: 'p1', measureIndex: 0, gapIndex: 0, events: melody([0, 2, 67]), seed: 'x' })
    if (!plan.ok) throw new Error(plan.reason)
    const out = apply(s, plan.actions)
    expect(show(out.parts[0].measures[0])).toBe('8:G q:C 8:D~ 8:D q:E 8:F~')
    expect(show(out.parts[0].measures[1])).toBe('8:F r8 rq rh')
  })

  it('inserting into empty bars needs no new bars (trailing rests are filler)', () => {
    const s = scoreOf(part('p1', [emptyBar(0), emptyBar(1)]))
    const plan = planRippleInsert({ score: s, partId: 'p1', measureIndex: 0, gapIndex: 0, events: melody([0, 8, 60], [8, 8, 62]), seed: 'x' })
    if (!plan.ok) throw new Error(plan.reason)
    const out = apply(s, plan.actions)
    expect(out.parts[0].measures).toHaveLength(2)
    expect(show(out.parts[0].measures[0])).toBe('h:C h:D')
    expect(show(out.parts[0].measures[1])).toBe('rw')
  })

  it('a tie from before the gap into the tail is removed', () => {
    const a = { ...q('C', 'half', 'tA'), tied: true }; const b = q('C', 'half', 'tB')
    const tie = { id: 'tie', from: { note: 'tA', pitch: 'tAp' }, to: { note: 'tB', pitch: 'tBp' } }
    const s = scoreOf(part('p1', [bar(0, [a, b])], [tie]))
    const plan = planRippleInsert({ score: s, partId: 'p1', measureIndex: 0, gapIndex: 1, events: melody([0, 4, 64]), seed: 'x' })
    if (!plan.ok) throw new Error(plan.reason)
    const out = apply(s, plan.actions)
    expect(out.parts[0].ties?.find(t => t.id === 'tie')).toBeUndefined()
    expect((out.parts[0].measures[0].notes[0] as Note).tied).toBe(false)
  })

  it('spells inserted notes in the key and keeps accidental memory per bar', () => {
    const s = { ...scoreOf(part('p1', [emptyBar(0)])), globalKeySig: { fifths: -1, mode: 'major' as const } }
    const plan = planRippleInsert({ score: s, partId: 'p1', measureIndex: 0, gapIndex: 0, events: melody([0, 4, 70], [4, 4, 71], [8, 4, 70]), seed: 'x' })
    if (!plan.ok) throw new Error(plan.reason)
    const out = apply(s, plan.actions)
    const accs = out.parts[0].measures[0].notes.filter(e => e.type === 'note').map(e => (e as Note).pitches[0].accidental)
    expect(accs).toEqual([null, 'natural', 'flat'])
  })

  it('refuses bars with a second voice', () => {
    const v2: Note = { ...q('C'), voice: 2 }
    const s = scoreOf(part('p1', [bar(0, [q('C'), v2])]))
    expect(planRippleInsert({ score: s, partId: 'p1', measureIndex: 0, gapIndex: 0, events: melody([0, 4, 60]), seed: 'x' }))
      .toEqual({ ok: false, reason: 'two-voices' })
  })

  it('is one undo step when dispatched as a batch (pure action list, deterministic ids)', () => {
    const s = scoreOf(part('p1', [bar(0, [q('C'), q('D'), q('E'), q('F')])]), part('p2', [emptyBar(0)]))
    const args = { score: s, partId: 'p1', measureIndex: 0, gapIndex: 0, events: melody([0, 16, 60]), seed: 'x' }
    expect(JSON.stringify(planRippleInsert(args))).toBe(JSON.stringify(planRippleInsert(args)))
  })

  it('restUnits with no events pushes everything later by pure rest (lead-in rests)', () => {
    const s = scoreOf(part('p1', [bar(0, [q('C'), q('D'), q('E'), q('F')]), emptyBar(1)]))
    const plan = planRippleInsert({ score: s, partId: 'p1', measureIndex: 0, gapIndex: 0, events: [], restUnits: 6, seed: 'x' })
    if (!plan.ok) throw new Error(plan.reason)
    const out = apply(s, plan.actions)
    expect(show(out.parts[0].measures[0])).toBe('rq r8 8:C~ 8:C q:D 8:E~')
    expect(show(out.parts[0].measures[1])).toBe('8:E q:F r8 rh')
  })
})
