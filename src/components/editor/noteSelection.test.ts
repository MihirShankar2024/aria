import { describe, it, expect } from 'vitest'
import { allSelectionKeys, deleteSelectionEdits, moveSelectionEdits, selectedEvents, selKey } from './noteSelection'
import { transposeChromatic } from '../../lib/transposition/transpose'
import type { Note, NoteEvent, Pitch, Score } from '../../types/score'

const p = (id: string, step: Pitch['step'], octave = 4): Pitch => ({ id, step, octave, accidental: null })
const note = (id: string, pitches: Pitch[]): Note => ({ id, type: 'note', pitches, duration: 'quarter', dots: 0, tied: false, voice: 1 })
const rest = (id: string): NoteEvent => ({ id, type: 'rest', duration: 'quarter', dots: 0, voice: 1 })

const score: Score = {
  id: 's', title: '', tempo: 120, tempoChanges: [],
  globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 0, mode: 'major' },
  parts: [{
    id: 'P', name: '', instrument: 'piano', clef: 'treble',
    measures: [{
      id: 'm1', number: 1,
      notes: [note('a', [p('a0', 'C'), p('a1', 'E'), p('a2', 'G')]), rest('r'), note('b', [p('b0', 'D')]), note('c', [p('c0', 'F')])],
    }],
  }],
}

describe('score-wide selection operations', () => {
  it('selects every notehead and rest', () => {
    expect([...allSelectionKeys(score)]).toEqual(['a#0', 'a#1', 'a#2', 'r', 'b#0', 'c#0'])
  })

  it('copies a partial chord as just its selected pitches, in score order', () => {
    const ev = selectedEvents(score, new Set([selKey('b', 0), selKey('a', 2), 'r']))
    expect(ev.map(e => e.id)).toEqual(['a', 'r', 'b'])
    expect((ev[0] as Note).pitches.map(x => x.id)).toEqual(['a2'])
  })

  it('deletes selected heads and closes the gap', () => {
    const [edit] = deleteSelectionEdits(score, new Set([selKey('a', 1), selKey('b', 0)]))
    const sounding = edit.notes.filter(n => n.type === 'note') as Note[]
    expect(sounding.map(n => n.id)).toEqual(['a', 'c'])
    expect(sounding[0].pitches.map(x => x.id)).toEqual(['a0', 'a2'])
  })

  it('re-pitches selected heads and re-keys them after the chord re-sorts', () => {
    // E4 up a minor sixth is C5: it moves above G4, so its key follows it to index 2.
    const { edits, newKeys } = moveSelectionEdits(score, new Set([selKey('a', 1)]), x => transposeChromatic(x, 8))
    const a = edits[0].notes[0] as Note
    expect(a.pitches.map(x => x.id)).toEqual(['a0', 'a2', 'a1'])
    expect(newKeys).toEqual(['a#2'])
  })
})
