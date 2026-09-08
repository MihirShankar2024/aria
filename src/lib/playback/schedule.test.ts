import { describe, it, expect } from 'vitest'
import type { Score, Part, Measure, NoteEvent, Pitch, Duration, VoiceNumber } from '../../types/score'
import { writtenOnsets, buildSoundingSchedule } from './schedule'

let c = 0
const id = () => `id${c++}`
function pitch(step: Pitch['step'], octave: number): Pitch {
  return { id: id(), step, octave, accidental: null }
}
function note(nid: string, dur: Duration, voice: VoiceNumber = 1): NoteEvent {
  return { id: nid, type: 'note', pitches: [pitch('C', 4)], duration: dur, dots: 0, tied: false, voice }
}
function rest(nid: string, dur: Duration, voice: VoiceNumber = 1): NoteEvent {
  return { id: nid, type: 'rest', duration: dur, dots: 0, voice }
}
function measure(number: number, notes: NoteEvent[]): Measure {
  return { id: id(), number, notes }
}
// 60bpm so one quarter = 1s.
function score(measures: Measure[]): Score {
  const part: Part = { id: 'p1', name: 'Part', instrument: 'piano', clef: 'treble', measures, ties: [], annotations: [] }
  return { id: 's', title: 'T', tempo: 60, globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 0, mode: 'major' }, parts: [part], tempoChanges: [] }
}

describe('writtenOnsets', () => {
  it('starts at a leading rest, not at the first sounding note', () => {
    const sc = score([measure(1, [rest('r1', 'half'), note('n1', 'half')])])
    const onsets = writtenOnsets(sc)
    expect(onsets.map(o => o.startSec)).toEqual([0, 2])
    // The sounding schedule, by contrast, only knows about the note.
    expect(buildSoundingSchedule(sc).heads.map(h => h.startSec)).toEqual([2])
  })

  it('spans each event, so the last entry ends at the written end', () => {
    const sc = score([measure(1, [note('n1', 'half'), rest('r1', 'half')])])
    const onsets = writtenOnsets(sc)
    expect(onsets[onsets.length - 1].endSec).toBeCloseTo(4)
  })

  it('scopes to a selection, rests included', () => {
    const sc = score([measure(1, [rest('r1', 'quarter'), note('n1', 'quarter'), note('n2', 'half')])])
    const onsets = writtenOnsets(sc, { includeNoteIds: new Set(['r1', 'n1']) })
    expect(onsets.map(o => o.startSec)).toEqual([0, 1])
  })

  it('leaves the sounding schedule timings unchanged across voices', () => {
    const sc = score([measure(1, [note('n1', 'half'), rest('r1', 'half'), note('n2', 'whole', 2)])])
    const heads = buildSoundingSchedule(sc).heads
    expect(heads.map(h => [h.noteId, h.startSec])).toEqual([['n1', 0], ['n2', 0]])
  })
})
