import { describe, it, expect } from 'vitest'
import { scoreReducer, createDefaultScore } from './scoreReducer'
import type { ScoreAction } from './actions'
import type { Score, NoteEvent } from '../types/score'
import { findRestViolations } from '../lib/rests'
import { effectiveTimeSigAt, measureBeatCount } from '../lib/beats'

// The reducer must be a PURE function of (score, action): replaying the same action on the same
// score has to produce byte-identical ids. The AI pipeline depends on it — each staged action is
// applied to the agent loop's working copy (whose ids the model is told about and then targets in
// later calls), again to build the review preview, and again on approve. When ADD_PART minted ids
// with crypto.randomUUID() the three passes disagreed, so a placeNote aimed at the part the AI had
// just created found no such part and silently no-opped: the new track landed empty.
const ids = (s: Score) => ({
  parts: s.parts.map(p => p.id),
  measures: s.parts.map(p => p.measures.map(m => m.id)),
})

const replay = (score: Score, actions: ScoreAction[]) => actions.reduce(scoreReducer, score)

describe('scoreReducer id determinism', () => {
  const base = createDefaultScore()

  const cases: [string, ScoreAction][] = [
    ['ADD_PART', { type: 'ADD_PART', name: 'Alto Sax', instrument: 'alto_sax', clef: 'treble', seed: 'seed-a' }],
    ['ADD_PIANO_PART', { type: 'ADD_PIANO_PART', seed: 'seed-b' }],
    ['ADD_MEASURES', { type: 'ADD_MEASURES', count: 3, seed: 'seed-c' }],
    ['INSERT_MEASURES', { type: 'INSERT_MEASURES', count: 2, at: 2, seed: 'seed-d' }],
  ]

  for (const [name, action] of cases) {
    it(`${name} produces the same ids on every replay`, () => {
      expect(ids(scoreReducer(base, action))).toEqual(ids(scoreReducer(base, action)))
    })
  }

  /**
   * Rests are minted by normalization, which runs on nearly every edit. When those ids came from
   * crypto.randomUUID() the three replays disagreed, so a rest the model had been shown in a tool
   * echo and then targeted (placeRest near:, replaceWithRest) resolved on the working copy and
   * silently no-opped on approve — the user approved a batch and quietly did not get that edit.
   */
  it('regrouped rests keep the same ids on every replay', () => {
    const base0 = createDefaultScore()
    const p = base0.parts[0]
    const m = p.measures[0]
    // Two eighth rests on beat 1 (they merge to a quarter rest) — normalization mints the survivor.
    const base = {
      ...base0,
      parts: [{ ...p, measures: [{ ...m, notes: [
        { id: 'er1', type: 'rest', duration: 'eighth', dots: 0, voice: 1 },
        { id: 'er2', type: 'rest', duration: 'eighth', dots: 0, voice: 1 },
      ] as NoteEvent[] }, ...p.measures.slice(1)] }],
    } as Score

    const a: ScoreAction = { type: 'NORMALIZE_MEASURE', partId: p.id, measureId: m.id }
    const one = scoreReducer(base, a).parts[0].measures[0].notes
    const two = scoreReducer(base, a).parts[0].measures[0].notes
    expect(one.map(n => n.duration)).toEqual(['quarter'])
    expect(one.map(n => n.id)).toEqual(two.map(n => n.id))
  })

  it('reserved tuplet slots keep the same ids on every replay', () => {
    const base = createDefaultScore()
    const p = base.parts[0]
    const a: ScoreAction = {
      type: 'PLACE_TUPLET_NOTE', partId: p.id, measureId: p.measures[0].id, voice: 1,
      played: 3, inSpaceOf: 2, baseDuration: 'eighth', baseDots: 0,
      duration: 'eighth', dots: 0, pitches: [{ id: 'pp', step: 'C', octave: 4, accidental: null }],
      noteId: 'tn1', atIndex: 0,
    }
    const shape = (s: Score) => ({
      notes: s.parts[0].measures[0].notes.map(n => n.id),
      tuplets: s.parts[0].measures[0].tuplets?.map(t => [t.id, ...t.memberIds]),
    })
    expect(shape(scoreReducer(base, a))).toEqual(shape(scoreReducer(base, a)))
    expect(shape(scoreReducer(base, a)).tuplets).toBeDefined()
  })

  it('gives every created id a distinct value', () => {
    const next = replay(base, cases.map(([, a]) => a))
    const all = [...next.parts.map(p => p.id), ...next.parts.flatMap(p => p.measures.map(m => m.id))]
    expect(new Set(all).size).toBe(all.length)
  })

  // The exact failure the user hit: add a part, then write into it using the id the first pass
  // handed back. The whole batch must replay onto the live score with the note still landing.
  it('a note placed into a newly added part survives replay', () => {
    const add: ScoreAction = { type: 'ADD_PART', name: 'Alto Sax', instrument: 'alto_sax', clef: 'treble', seed: 'seed-e' }
    const staged = scoreReducer(base, add)
    const sax = staged.parts.at(-1)!
    const batch: ScoreAction[] = [add, {
      type: 'ADD_NOTE',
      partId: sax.id,
      measureId: sax.measures[0].id,
      note: { id: 'n1', type: 'note', pitches: [{ id: 'p1', step: 'A', octave: 4, accidental: null }], duration: 'quarter', dots: 0, tied: false, voice: 1 },
    }]

    const applied = replay(base, batch)
    const saxAfter = applied.parts.find(p => p.id === sax.id)
    expect(saxAfter, 'the added part keeps its id across replay').toBeDefined()
    expect(saxAfter!.measures[0].notes.map(n => n.id)).toEqual(['n1'])
  })
})

/**
 * Rest grouping is a DOCUMENT INVARIANT, not a rendering choice: after any action, every voice's
 * rests must be in the canonical beat-revealing form (docs/notation-engraving-spec.md).
 * `settleMeasure` is the single chokepoint that enforces it, so these tests assert the invariant
 * after each action type rather than testing the normalizer (see lib/rests.test.ts for that).
 */
describe('rest-grouping invariant', () => {
  const eighth = (id: string): NoteEvent =>
    ({ id, type: 'note', pitches: [{ id: `p-${id}`, step: 'C', octave: 4, accidental: null }], duration: 'eighth', dots: 0, tied: false, voice: 1 })
  const quarter = (id: string): NoteEvent =>
    ({ id, type: 'note', pitches: [{ id: `p-${id}`, step: 'C', octave: 4, accidental: null }], duration: 'quarter', dots: 0, tied: false, voice: 1 })

  // A one-part score whose first bar holds exactly `notes`, in 4/4.
  const barWith = (notes: NoteEvent[]) => {
    const base = createDefaultScore()
    const part = base.parts[0]
    const measure = part.measures[0]
    return {
      score: { ...base, parts: [{ ...part, measures: [{ ...measure, notes }, ...part.measures.slice(1)] }] } as Score,
      partId: part.id,
      measureId: measure.id,
    }
  }

  const violations = (s: Score, partId: string, measureId: string) => {
    const part = s.parts.find(p => p.id === partId)!
    const idx = part.measures.findIndex(m => m.id === measureId)
    const m = part.measures[idx]
    return findRestViolations(m.notes, effectiveTimeSigAt(part.measures, idx, s.globalTimeSig), m.tuplets)
  }

  /**
   * The reported bug, reproduced exactly. A tuplet EXEMPTS its voice from rest canonicalization
   * (the dyadic grid doesn't hold inside one). Deleting members until the group falls below two
   * dissolves it — and the old reducer normalized BEFORE pruning, so the pass saw the doomed
   * tuplet, skipped the voice, and the prune then removed the tuplet with nothing left to re-run
   * it. Those rests stayed non-canonical forever. This is the "make a change, revert it, try
   * again" path the AI could get stuck in.
   */
  const eighthRest = (id: string): NoteEvent => ({ id, type: 'rest', duration: 'eighth', dots: 0, voice: 1 })

  /**
   * Two eighth rests filling beat 1. On the dyadic grid these MUST collapse to a single quarter
   * rest (spec Rule 1 — combine rests within a beat), so they are an unambiguous violation the
   * moment the voice stops being tuplet-exempt. Placed first so their offsets stay inside beat 1
   * no matter what is deleted after them.
   */
  const barWithExemptedRests = () => {
    const members = ['t1', 't2', 't3']
    const built = barWith([eighthRest('er1'), eighthRest('er2'), ...members.map(eighth), quarter('a')])
    // CREATE_TUPLET does not itself settle the bar, so the rests stay unmerged — correctly, since
    // the voice is now exempt.
    const withTuplet = scoreReducer(built.score, {
      type: 'CREATE_TUPLET', partId: built.partId, measureId: built.measureId, memberIds: members, played: 3, inSpaceOf: 2,
    })
    expect(withTuplet.parts[0].measures[0].tuplets).toHaveLength(1)
    expect(withTuplet.parts[0].measures[0].notes.filter(n => n.type === 'rest')).toHaveLength(2)
    return { ...built, score: withTuplet }
  }

  const restShape = (s: Score) =>
    s.parts[0].measures[0].notes.filter(n => n.type === 'rest').map(n => n.duration)

  /**
   * The reported bug, reproduced exactly. A tuplet EXEMPTS its voice from rest canonicalization
   * (the dyadic grid doesn't hold inside one). Deleting members until the group falls below two
   * dissolves it — and the old reducer normalized BEFORE pruning, so the pass saw the doomed
   * tuplet, skipped the voice, and the prune then removed the tuplet with nothing left to re-run
   * it. Those two eighth rests stayed unmerged forever. This is the "make a change, revert it,
   * try again" path the AI could get stuck in.
   */
  it('canonicalizes rests when a deletion dissolves a tuplet', () => {
    const { score, partId, measureId } = barWithExemptedRests()

    // Delete two members → the group drops below two and dissolves.
    const after = replay(score, [
      { type: 'DELETE_NOTE', partId, measureId, noteId: 't2' },
      { type: 'DELETE_NOTE', partId, measureId, noteId: 't3' },
    ])

    expect(after.parts[0].measures[0].tuplets, 'the tuplet dissolved').toBeUndefined()
    expect(restShape(after), 'beat 1 must collapse to one quarter rest').toEqual(['quarter'])
    expect(violations(after, partId, measureId)).toEqual([])
  })

  it('canonicalizes rests when a tuplet is removed outright (the literal revert)', () => {
    const { score, partId, measureId } = barWithExemptedRests()
    const tupletId = score.parts[0].measures[0].tuplets![0].id

    // Ungroup. Those events are back on the dyadic grid and must obey the normal rules again.
    const after = scoreReducer(score, { type: 'REMOVE_TUPLET', partId, measureId, tupletId })

    expect(after.parts[0].measures[0].tuplets).toBeUndefined()
    expect(restShape(after), 'beat 1 must collapse to one quarter rest').toEqual(['quarter'])
    expect(violations(after, partId, measureId)).toEqual([])
  })

  it('NORMALIZE_MEASURE repairs a bar without changing its total duration', () => {
    // A half rest spanning beats 2-3 hides the bar's midpoint — illegal, but constructed directly
    // here as if some path had leaked it through.
    const { score, partId, measureId } = barWith([
      quarter('a'),
      { id: 'bad', type: 'rest', duration: 'half', dots: 0, voice: 1 },
      quarter('d'),
    ])
    expect(violations(score, partId, measureId)).toEqual([1])

    const after = scoreReducer(score, { type: 'NORMALIZE_MEASURE', partId, measureId })
    const notes = after.parts[0].measures[0].notes

    expect(violations(after, partId, measureId)).toEqual([])
    expect(notes.map(n => `${n.duration}${n.type === 'rest' ? 'r' : 'n'}`))
      .toEqual(['quartern', 'quarterr', 'quarterr', 'quartern'])
    // Duration-invariant: the repair respells silence, it never changes what was composed.
    expect(measureBeatCount(after.parts[0].measures[0], 1)).toBeCloseTo(4)
    expect(notes.filter(n => n.type === 'note').map(n => n.id)).toEqual(['a', 'd'])
  })

  it('holds the invariant across a place / delete / re-place sequence', () => {
    const { score, partId, measureId } = barWith([])
    const place = (id: string, duration: 'quarter' | 'eighth'): ScoreAction => ({
      type: 'ADD_NOTE', partId, measureId,
      note: { id, type: 'note', pitches: [{ id: `p-${id}`, step: 'E', octave: 4, accidental: null }], duration, dots: 0, tied: false, voice: 1 },
    })

    // Write a bar, tear most of it out, write it again — the AI's revert-and-retry shape.
    const steps: ScoreAction[] = [
      place('x1', 'quarter'), place('x2', 'eighth'), place('x3', 'eighth'), place('x4', 'quarter'),
      { type: 'DELETE_NOTE', partId, measureId, noteId: 'x2' },
      { type: 'DELETE_NOTE', partId, measureId, noteId: 'x3' },
      { type: 'FILL_MEASURE_RESTS', partId, measureId },
      { type: 'DELETE_NOTE', partId, measureId, noteId: 'x4' },
      place('x5', 'eighth'),
    ]

    let s = score
    for (const [i, action] of steps.entries()) {
      s = scoreReducer(s, action)
      expect(violations(s, partId, measureId), `non-canonical after step ${i} (${action.type})`).toEqual([])
    }
  })
})
