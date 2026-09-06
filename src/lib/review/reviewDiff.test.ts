import { describe, it, expect } from 'vitest'
import type { Score, Part, Measure } from '../../types/score'
import { computeTrackReviewPlan } from './reviewDiff'

function score(): Score {
  const measures: Measure[] = Array.from({ length: 4 }, (_, i) => ({ id: `m${i + 1}`, number: i + 1, notes: [] }))
  const part: Part = { id: 'p1', name: 'Part', instrument: 'piano', clef: 'treble', measures, ties: [], annotations: [] }
  return { id: 's', title: 'T', tempo: 60, globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 0, mode: 'major' }, parts: [part], tempoChanges: [] }
}

describe('computeTrackReviewPlan', () => {
  it('leaves tracks unchanged when nothing differs', () => {
    expect(computeTrackReviewPlan(score(), score()).map(e => e.kind)).toEqual(['unchanged'])
  })

  it('clones every track for a global key signature change', () => {
    const preview: Score = { ...score(), globalKeySig: { fifths: 2, mode: 'major' } }
    expect(computeTrackReviewPlan(score(), preview).map(e => e.kind)).toEqual(['modified'])
  })

  it('clones every track for a global time signature change', () => {
    const preview: Score = { ...score(), globalTimeSig: { beats: 3, beatType: 4 } }
    expect(computeTrackReviewPlan(score(), preview).map(e => e.kind)).toEqual(['modified'])
  })

  it('does not clone tracks for a tempo-only change', () => {
    const preview: Score = { ...score(), tempo: 96 }
    expect(computeTrackReviewPlan(score(), preview).map(e => e.kind)).toEqual(['unchanged'])
  })
})
