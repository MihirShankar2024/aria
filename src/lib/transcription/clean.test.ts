import { describe, it, expect } from 'vitest'
import type { PitchEvent } from '../../types/audio'
import { cleanNotes } from './clean'

const pe = (midiNote: number, startTime: number, endTime: number, extra: Partial<PitchEvent> = {}): PitchEvent =>
  ({ midiNote, startTime, endTime, amplitude: 0.8, ...extra })

describe('cleanNotes', () => {
  it('drops quiet detections', () => {
    expect(cleanNotes([pe(60, 0, 0.5, { amplitude: 0.1 }), pe(62, 0.5, 1)], { tempo: 120 }).map(n => n.midi)).toEqual([62])
  })

  it('takes the detector\'s pitch as decided (cents are not re-rounded)', () => {
    const evs = [pe(62, 0, 0.4, { cents: -48 }), pe(64, 0.5, 0.9, { cents: 45 }), pe(65, 1, 1.4, { cents: -50 })]
    expect(cleanNotes(evs, { tempo: 120 }).map(n => n.midi)).toEqual([62, 64, 65])
  })

  it('a blip between two halves of a held note is dropped and the note re-joined', () => {
    const evs = [pe(67, 0, 0.6), pe(68, 0.6, 0.64), pe(67, 0.65, 1.2)]
    const out = cleanNotes(evs, { tempo: 100 })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ midi: 67, startSec: 0, endSec: 1.2 })
  })

  it('keeps genuinely repeated notes with a real gap', () => {
    const out = cleanNotes([pe(60, 0, 0.4), pe(60, 0.5, 0.9)], { tempo: 120 })
    expect(out).toHaveLength(2)
  })

  it('keeps a re-attacked repeated note however short the gap', () => {
    const out = cleanNotes([pe(64, 0, 0.59), pe(64, 0.6, 1.2, { reattack: true })], { tempo: 100 })
    expect(out).toHaveLength(2)
    expect(out[0].reattack).toBeUndefined()
    expect(out[1].reattack).toBe(true)
  })

  it('fixes an isolated short octave blip', () => {
    const out = cleanNotes([pe(62, 0, 0.4), pe(75, 0.5, 0.6), pe(64, 1, 1.4)], { tempo: 120 })
    expect(out.map(n => n.midi)).toEqual([62, 63, 64])
  })

  it('keeps a held octave leap and back', () => {
    const out = cleanNotes([pe(69, 0, 0.4), pe(57, 0.5, 0.9), pe(69, 1, 1.4)], { tempo: 120 })
    expect(out.map(n => n.midi)).toEqual([69, 57, 69])
  })

  it('does not "fix" a real leap', () => {
    const out = cleanNotes([pe(60, 0, 0.4), pe(72, 0.5, 0.9), pe(74, 1, 1.4)], { tempo: 120 })
    expect(out.map(n => n.midi)).toEqual([60, 72, 74])
  })

  it('drops blips shorter than half a sixteenth, extending a contiguous predecessor', () => {
    // 120 bpm → a sixteenth is 0.125 s, half is 0.0625 s
    const out = cleanNotes([pe(60, 0, 0.5), pe(65, 0.5, 0.54), pe(62, 1, 1.5)], { tempo: 120 })
    expect(out.map(n => n.midi)).toEqual([60, 62])
    expect(out[0].endSec).toBeCloseTo(0.54)
  })

  it('trims overlaps to keep the line monophonic', () => {
    const out = cleanNotes([pe(60, 0, 0.7), pe(64, 0.5, 1)], { tempo: 120 })
    expect(out[0].endSec).toBe(0.5)
  })

  it('a coinciding harmonic ghost is dropped in favour of the louder sung note', () => {
    const out = cleanNotes([pe(60, 0, 0.5, { amplitude: 0.9 }), pe(72, 0.02, 0.48, { amplitude: 0.4 })], { tempo: 120 })
    expect(out.map(n => n.midi)).toEqual([60])
  })

})
