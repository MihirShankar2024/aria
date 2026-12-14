import { describe, it, expect } from 'vitest'
import { resolvePartAccidentals } from '../accidentals'
import { scoreReducer } from '../../state/scoreReducer'
import type { Measure, Note, NoteEvent, Part, Pitch, Score } from '../../types/score'
import { planRippleInsert } from './ripple'
import { fromUnits } from './notate'
import { spellingToMidi } from './spell'
import { prepareSungKeyInsert, respellNotes } from './respell'

let n = 0
const q = (step: Pitch['step'], id = `n${n++}`, acc: Pitch['accidental'] = null): Note =>
  ({ id, type: 'note', pitches: [{ id: `${id}p`, step, octave: 4, accidental: acc }], duration: 'quarter', dots: 0, tied: false, voice: 1 })
const rest = (id: string): NoteEvent => ({ id, type: 'rest', duration: 'whole', dots: 0, voice: 1 })
const bar = (i: number, notes: NoteEvent[], keySig?: Score['globalKeySig']): Measure =>
  ({ id: `m${i}`, number: i + 1, notes, ...(keySig ? { keySig } : {}) })
const part = (id: string, measures: Measure[]): Part =>
  ({ id, name: id, instrument: 'piano', clef: 'treble', measures, ties: [], annotations: [] })
const scoreOf = (...parts: Part[]): Score =>
  ({ id: 's', title: 'T', tempo: 100, globalTimeSig: { beats: 4, beatType: 4 }, globalKeySig: { fifths: 0, mode: 'major' }, parts, tempoChanges: [] })

const G = { fifths: 1, mode: 'major' as const }
const F = { fifths: -1, mode: 'major' as const }

const midiOf = (s: Score, partId: string, measureIndex: number, noteIndex: number) => {
  const p = s.parts.find(x => x.id === partId)!
  const offsets = resolvePartAccidentals(p.measures, p.ties, s.globalKeySig)
  const note = p.measures[measureIndex].notes[noteIndex]
  if (note.type !== 'note') throw new Error('rest')
  const pitch = note.pitches[0]
  return spellingToMidi({ step: pitch.step, octave: pitch.octave, alter: offsets.get(pitch.id) ?? 0 })
}

describe('respellNotes', () => {
  it('writes F♯ as a diatonic F when the key becomes G, and keeps F natural as a natural', () => {
    const notes = [q('F', 'sharp', 'sharp'), q('F', 'nat')]
    const sounding = new Map([['sharpp', 1], ['natp', 0]])
    const out = respellNotes(notes, sounding, G)
    expect(out.map(e => e.type === 'note' ? e.pitches[0].accidental : null)).toEqual([null, 'natural'])
    expect(out.map(e => e.type === 'note' ? e.pitches[0].step : '')).toEqual(['F', 'F'])
  })
})

describe('prepareSungKeyInsert', () => {
  it('puts the signature on the insertion measure and keeps every existing pitch', () => {
    const s = scoreOf(
      part('p1', [
        bar(0, [q('C'), q('D'), q('E'), q('F')]),
        bar(1, [q('F'), q('G'), q('A'), q('B')]),
        bar(2, [q('B')], F),
      ]),
      part('p2', [
        bar(0, [rest('r0')]),
        bar(1, [q('F', 'other')]),
        bar(2, [q('B', 'later')], F),
      ]),
    )
    const prep = prepareSungKeyInsert(s, { partId: 'p1', measureIndex: 1, keySig: G })
    expect(prep).not.toBeNull()
    if (!prep) return
    const plan = planRippleInsert({
      score: prep.score, partId: 'p1', measureIndex: 1, gapIndex: 0,
      events: [{ onset: fromUnits(0), length: fromUnits(4), pitches: [{ midi: 66 }] }],
      seed: 'x',
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    const out = [prep.actions, plan.actions].flat().reduce(scoreReducer, s)

    expect(out.globalKeySig).toEqual({ fifths: 0, mode: 'major' })
    expect(out.parts[0].measures[0].keySig).toBeUndefined()
    expect(out.parts[0].measures[1].keySig).toEqual(G)
    expect(out.parts[1].measures[1].keySig).toEqual(G)
    // A later signature is left alone, so the new key stops there.
    expect(out.parts[0].measures[2].keySig).toEqual(F)
    expect(out.parts[1].measures[2].notes[0]).toMatchObject({ pitches: [{ step: 'B', accidental: null }] })

    const inserted = out.parts[0].measures[1].notes[0]
    expect(inserted).toMatchObject({ type: 'note', pitches: [{ step: 'F', accidental: null }] })
    expect(midiOf(out, 'p1', 1, 0)).toBe(66)
    // The F that was already in the bar is pushed later and stays F natural, not F♯.
    expect(midiOf(out, 'p1', 1, 1)).toBe(65)
    expect(out.parts[0].measures[1].notes[1]).toMatchObject({ pitches: [{ accidental: 'natural' }] })
    // The other part's F, which the insert does not rewrite, is respellled the same way.
    expect(midiOf(out, 'p2', 1, 0)).toBe(65)
    expect(out.parts[1].measures[1].notes[0]).toMatchObject({ pitches: [{ step: 'F', accidental: 'natural' }] })
    // Notes before the insertion measure are untouched.
    expect(midiOf(out, 'p1', 0, 3)).toBe(65)
    expect(out.parts[0].measures[0].notes[3]).toMatchObject({ pitches: [{ accidental: null }] })
  })

  it('does nothing when the insertion measure is already in that key', () => {
    const s = scoreOf(part('p1', [bar(0, [q('C')], G)]))
    expect(prepareSungKeyInsert(s, { partId: 'p1', measureIndex: 0, keySig: G })).toBeNull()
  })
})
