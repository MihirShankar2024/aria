import { describe, it, expect } from 'vitest'
import type { Score, Part, Measure, Note, Pitch, VoiceNumber, Duration } from '../../types/score'
import { scoreForAi, projectMeasureById } from './serializeForAi'
import { executeToolCall } from './executor'

// ── fixtures ────────────────────────────────────────────────────────────────
let c = 0
const id = () => `id${c++}`
function pitch(step: Pitch['step'], octave: number, accidental: Pitch['accidental'] = null): Pitch {
  return { id: id(), step, octave, accidental }
}
function note(dur: Duration, voice: VoiceNumber, ...pitches: Pitch[]): Note {
  return { id: id(), type: 'note', pitches, duration: dur, dots: 0, tied: false, voice }
}
function measure(number: number, notes: Note[]): Measure {
  return { id: `m${number}`, number, notes }
}
/** A single-part score. instrument defaults to the Bb trumpet (transposition +2). */
function score(measures: Measure[], instrument = 'trumpet_bb', globalKeySig: Score['globalKeySig'] = { fifths: 0, mode: 'minor' }): Score {
  const part: Part = { id: 'p1', name: 'Part', instrument, clef: 'treble', measures, ties: [], annotations: [] }
  return { id: 's', title: 'T', tempo: 60, globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig, parts: [part], tempoChanges: [] }
}

const written = { pitchDisplay: 'written' as const }
const concert = { pitchDisplay: 'concert' as const }

describe('scoreForAi — transposing parts in transposed view', () => {
  it('shows a Bb trumpet part in WRITTEN pitch + written key when the view is transposed', () => {
    // concert A minor (fifths 0). Bb trumpet written = B minor (fifths +2), and concert A4 reads D5.
    const s = score([measure(1, [note('quarter', 1, pitch('A', 4))])])
    const out = JSON.parse(scoreForAi(s, { partIds: [], measureNumbers: [], noteIds: [] }, written))
    const part = out.parts[0]
    expect(part.displayPitch).toBe('written')
    expect(part.keySig).toEqual({ fifths: 2, mode: 'minor' })   // B minor written
    const p = part.measures[0].notes[0].pitches[0]
    expect([p.step, p.octave]).toEqual(['B', 4])                 // concert A4 → written B4 (up a major 2nd)
  })

  it('leaves the part in CONCERT pitch (no displayPitch/keySig) in concert view', () => {
    const s = score([measure(1, [note('quarter', 1, pitch('A', 4))])])
    const part = JSON.parse(scoreForAi(s, { partIds: [], measureNumbers: [], noteIds: [] }, concert)).parts[0]
    expect(part.displayPitch).toBeUndefined()
    expect(part.keySig).toBeUndefined()
    expect(part.measures[0].notes[0].pitches[0].step).toBe('A')
  })

  it('does not transpose a non-transposing part even in transposed view', () => {
    const s = score([measure(1, [note('quarter', 1, pitch('A', 4))])], 'piano')
    const part = JSON.parse(scoreForAi(s, { partIds: [], measureNumbers: [], noteIds: [] }, written)).parts[0]
    expect(part.displayPitch).toBeUndefined()
    expect(part.measures[0].notes[0].pitches[0].step).toBe('A')
  })
})

describe('projectMeasureById — echo matches the snapshot space', () => {
  it('echoes a written part in written pitch', () => {
    const s = score([measure(1, [note('quarter', 1, pitch('A', 4))])])
    const m = projectMeasureById(s, 'p1', 'm1', true)!
    expect(m.notes[0]!.pitches![0].step).toBe('B')   // written
  })
})

describe('executor — pitch space defaults to the displayed space', () => {
  const emptyMeasure = () => score([measure(1, [])])

  it('interprets a placeNote pitch as WRITTEN in transposed view (no explicit pitchSpace)', () => {
    // Model composes written B minor: writes B4. Stored concert should be A4 (down a major 2nd).
    const out = executeToolCall(emptyMeasure(), 'placeNote', {
      partId: 'p1', measureId: 'm1', pitch: { step: 'B', octave: 4, accidental: null },
      duration: 'quarter', dots: 0, voice: 1, anchor: { kind: 'append' },
    }, /* transposedView */ true)
    expect(out.isError).toBe(false)
    const added = out.actions.find(a => a.type === 'ADD_NOTE') as { note: Note }
    expect([added.note.pitches[0].step, added.note.pitches[0].octave]).toEqual(['A', 4])
  })

  it('interprets a placeNote pitch as CONCERT in concert view', () => {
    const out = executeToolCall(emptyMeasure(), 'placeNote', {
      partId: 'p1', measureId: 'm1', pitch: { step: 'B', octave: 4, accidental: null },
      duration: 'quarter', dots: 0, voice: 1, anchor: { kind: 'append' },
    }, /* transposedView */ false)
    const added = out.actions.find(a => a.type === 'ADD_NOTE') as { note: Note }
    expect(added.note.pitches[0].step).toBe('B')   // stored as-is (concert)
  })

  it('honours an explicit pitchSpace:concert override in transposed view', () => {
    const out = executeToolCall(emptyMeasure(), 'placeNote', {
      partId: 'p1', measureId: 'm1', pitch: { step: 'B', octave: 4, accidental: null },
      duration: 'quarter', dots: 0, voice: 1, anchor: { kind: 'append' }, pitchSpace: 'concert',
    }, true)
    const added = out.actions.find(a => a.type === 'ADD_NOTE') as { note: Note }
    expect(added.note.pitches[0].step).toBe('B')   // not converted
  })

  it('removeChordNote matches a written pitch against the concert store', () => {
    // Chord stored concert A4+C5. In transposed view those read written B4+D5.
    const s = score([measure(1, [note('quarter', 1, pitch('A', 4), pitch('C', 5))])])
    const noteId = s.parts[0].measures[0].notes[0].id
    const out = executeToolCall(s, 'removeChordNote', {
      partId: 'p1', measureId: 'm1', noteId, pitch: { step: 'D', octave: 5, accidental: null },
    }, true)
    expect(out.isError).toBe(false)   // written D5 resolved to concert C5 and matched
  })
})
