import { describe, it, expect } from 'vitest'
import { scoreReducer, createDefaultScore } from './scoreReducer'
import type { ScoreAction } from './actions'
import type { Score } from '../types/score'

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
