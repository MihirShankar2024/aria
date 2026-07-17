import { describe, it, expect } from 'vitest'
import type { Score, Part, Measure } from '../../types/score'
import { describeActivity, type ActivityCall } from './activity'

// Bars 1..8 with stable, predictable ids ('m1'..'m8') so a call can target one by id.
function score(): Score {
  const measures: Measure[] = Array.from({ length: 8 }, (_, i) => ({ id: `m${i + 1}`, number: i + 1, notes: [] }))
  const part: Part = { id: 'p1', name: 'Part', instrument: 'piano', clef: 'treble', measures, ties: [], annotations: [] }
  return { id: 's', title: 'T', tempo: 60, globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 0, mode: 'major' }, parts: [part], tempoChanges: [] }
}

const call = (name: string, input: Record<string, unknown> = {}): ActivityCall => ({ name, input })

describe('describeActivity', () => {
  it('folds a batch of writes across bars into one range', () => {
    const blocks = [
      call('placeNote', { partId: 'p1', measureId: 'm5' }),
      call('placeNote', { partId: 'p1', measureId: 'm6' }),
      call('placeNote', { partId: 'p1', measureId: 'm8' }),
    ]
    expect(describeActivity(blocks, score())).toBe('Writing bars 5–8')
  })

  it('uses the singular for a single bar', () => {
    expect(describeActivity([call('placeNote', { partId: 'p1', measureId: 'm5' })], score())).toBe('Writing bar 5')
  })

  it('leads with the structural step when a batch both adds bars and fills them', () => {
    const blocks = [
      call('placeNote', { partId: 'p1', measureId: 'm5' }),
      call('setTimeSig', { beats: 6, beatType: 8 }),
      call('addMeasures', { count: 4 }),
    ]
    expect(describeActivity(blocks, score())).toBe('Setting the time signature')
  })

  it('describes reads without inventing a bar number', () => {
    expect(describeActivity([call('analyzeHarmony', { fromMeasure: 1, toMeasure: 4 })], score())).toBe('Checking the harmony')
  })

  it('falls back to a bar-less label when the measureId is unresolvable', () => {
    expect(describeActivity([call('placeNote', { partId: 'p1', measureId: 'gone' })], score())).toBe('Writing notes')
  })

  it('stays generic for an unmapped tool rather than guessing', () => {
    expect(describeActivity([call('someFutureTool', {})], score())).toBe('Working')
  })

  it('ignores askUser, which has its own UI', () => {
    expect(describeActivity([call('askUser', { question: 'Which key?' })], score())).toBe('Working')
  })

  it('handles an empty batch (a text-only message)', () => {
    expect(describeActivity([], score())).toBe('Thinking')
  })
})
