import { effectiveKeySig, keySigOffsets, resolvePartAccidentals } from '../accidentals'
import type { ScoreAction } from '../../state/actions'
import type { KeySig, NoteEvent, Score } from '../../types/score'
import { BarAccidentals, spellMidi, spellingToMidi } from './spell'

const sameKey = (a: KeySig, b: KeySig) => a.fifths === b.fifths && a.mode === b.mode

/** Rewrite these notes so they sound the same in `key`. Rests pass through. Pitch ids stay. */
export function respellNotes(notes: NoteEvent[], sounding: Map<string, number>, key: KeySig): NoteEvent[] {
  const bar = new BarAccidentals(keySigOffsets(key.fifths))
  return notes.map(e => {
    if (e.type !== 'note') return e
    return {
      ...e,
      pitches: e.pitches.map(p => {
        const midi = spellingToMidi({ step: p.step, octave: p.octave, alter: sounding.get(p.id) ?? 0 })
        const spelled = spellMidi(midi, key)
        return { ...p, step: spelled.step, octave: spelled.octave, accidental: bar.write(spelled) }
      }),
    }
  })
}

/** First measure index after `start` that already carries its own signature, or the end. */
function inheritsUntil(measures: { keySig?: KeySig }[], start: number): number {
  for (let i = start + 1; i < measures.length; i++) {
    if (measures[i].keySig) return i
  }
  return measures.length
}

/**
 * Stamp `keySig` on the insertion measure of a copy of the score, and respell every note that
 * would otherwise change pitch: from that measure through the next signature, on every part.
 * The copy is what the ripple planner should read. `actions` apply the same signature, plus the
 * respell of every part except the one being inserted into (the planner rewrites that part).
 * Returns null when that measure is already in `keySig`.
 */
export function prepareSungKeyInsert(score: Score, o: {
  partId: string
  measureIndex: number
  keySig: KeySig
}): { score: Score; actions: ScoreAction[] } | null {
  const target = score.parts.find(p => p.id === o.partId)
  const measure = target?.measures[o.measureIndex]
  if (!target || !measure) return null
  if (sameKey(effectiveKeySig(target.measures, o.measureIndex, score.globalKeySig), o.keySig)) return null

  const next = structuredClone(score)
  const edits: { partId: string; measureId: string; notes: NoteEvent[] }[] = []
  for (const part of next.parts) {
    const original = score.parts.find(p => p.id === part.id)
    if (!original || o.measureIndex >= part.measures.length) continue
    const end = Math.min(inheritsUntil(original.measures, o.measureIndex), part.measures.length)
    const sounding = resolvePartAccidentals(original.measures, original.ties, score.globalKeySig)
    for (let i = o.measureIndex; i < end; i++) {
      const notes = respellNotes(original.measures[i].notes, sounding, o.keySig)
      part.measures[i] = { ...part.measures[i], notes }
      if (part.id !== o.partId && notes.some(n => n.type === 'note')) {
        edits.push({ partId: part.id, measureId: part.measures[i].id, notes })
      }
    }
    part.measures[o.measureIndex] = { ...part.measures[o.measureIndex], keySig: o.keySig }
  }

  const actions: ScoreAction[] = [
    { type: 'SET_SCORE_KEY_SIG_AT', measureNumber: measure.number, keySig: o.keySig },
  ]
  if (edits.length) actions.push({ type: 'APPLY_MEASURE_NOTES', edits })
  return { score: next, actions }
}
