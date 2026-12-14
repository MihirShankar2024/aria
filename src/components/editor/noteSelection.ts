import type { NoteEvent, Pitch, Score } from '../../types/score'
import { normalizeMeasureRests } from '../../lib/rests'
import { effectiveTimeSigAt } from '../../lib/beats'

// Per-notehead selection model. Selection sets carry composite keys instead of bare
// event ids, so a chord can be partially selected:
//   - a note pitch  → `"<eventId>#<pitchIndex>"`
//   - a whole event (rest, which has no pitches) → `"<eventId>"`
// `pitchIndex` aligns with `Note.pitches[i]` (and the renderer's `ys[i]`/`xs[i]`).

// A rubber-band selection drag in *client* (viewport) coordinates. Lives in ScoreEditor so a
// single drag can span multiple track canvases; each canvas converts it to its own local space
// via its container rect. `s` = start (mousedown), `c` = current (last pointer position).
export interface SelectionDrag {
  sx: number
  sy: number
  cx: number
  cy: number
}

export function selKey(id: string, pitchIndex?: number): string {
  return pitchIndex === undefined ? id : `${id}#${pitchIndex}`
}

export function parseSelKey(key: string): { id: string; pitchIndex: number | null } {
  const hash = key.lastIndexOf('#')
  if (hash < 0) return { id: key, pitchIndex: null }
  return { id: key.slice(0, hash), pitchIndex: Number(key.slice(hash + 1)) }
}

// Group a selection set by event id. The value is the set of selected pitch indices,
// or 'all' for a whole-event key (a selected rest).
export function selectionByEvent(sel: Set<string>): Map<string, Set<number> | 'all'> {
  const map = new Map<string, Set<number> | 'all'>()
  for (const key of sel) {
    const { id, pitchIndex } = parseSelKey(key)
    if (pitchIndex === null) { map.set(id, 'all'); continue }
    const existing = map.get(id)
    if (existing === 'all') continue
    const set = existing ?? new Set<number>()
    set.add(pitchIndex)
    map.set(id, set)
  }
  return map
}

// Whether a specific notehead is selected.
export function isPitchSelected(byEvent: Map<string, Set<number> | 'all'>, id: string, pitchIndex: number): boolean {
  const sel = byEvent.get(id)
  return sel === 'all' || (sel instanceof Set && sel.has(pitchIndex))
}

// Apply `fn` to only the selected pitches of each event, preserving pitch order so
// indices stay stable across edits. Notes with no selected pitches are untouched.
export function mapSelectedPitches(
  notes: NoteEvent[],
  byEvent: Map<string, Set<number> | 'all'>,
  fn: (pitch: Pitch) => Pitch,
): NoteEvent[] {
  return notes.map(ev => {
    if (ev.type !== 'note') return ev
    const sel = byEvent.get(ev.id)
    if (!sel) return ev
    // Keep the source notehead id on the transformed pitch so ties/slurs follow the head.
    return { ...ev, pitches: ev.pitches.map((p, i) => (sel === 'all' || sel.has(i) ? { ...fn(p), id: p.id } : p)) }
  })
}

const STEP_ORDER: Record<string, number> = { C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6 }
// Staff-line rank (low→high). Accidentals don't change line position, so diatonic
// order is what rendering uses; ties between same-line pitches keep input order.
const pitchRank = (p: Pitch) => p.octave * 7 + STEP_ORDER[p.step]

// Like `mapSelectedPitches`, but re-sorts each touched chord low→high afterwards and
// reports the new composite keys for the moved heads (their indices shift on sort).
// Use when a transform can reorder pitches (a per-head move/transpose) so the stored
// array stays canonical and the selection keeps tracking the same physical heads.
export function moveSelectedPitches(
  notes: NoteEvent[],
  byEvent: Map<string, Set<number> | 'all'>,
  fn: (pitch: Pitch) => Pitch,
): { notes: NoteEvent[]; newKeys: string[] } {
  const newKeys: string[] = []
  const out = notes.map(ev => {
    const sel = byEvent.get(ev.id)
    if (!sel) return ev
    if (ev.type !== 'note') { newKeys.push(ev.id); return ev }  // selected rest stays selected
    const tagged = ev.pitches.map((p, i) => {
      const selected = sel === 'all' || sel.has(i)
      // Keep the source notehead id on the transformed pitch so ties/slurs follow the head.
      return { pitch: selected ? { ...fn(p), id: p.id } : p, selected }
    })
    tagged.sort((a, b) => pitchRank(a.pitch) - pitchRank(b.pitch))
    tagged.forEach((t, i) => { if (t.selected) newKeys.push(selKey(ev.id, i)) })
    return { ...ev, pitches: tagged.map(t => t.pitch) }
  })
  return { notes: out, newKeys }
}

// Remove selected noteheads: drop selected rests; strip selected pitch indices from
// chords; drop any note left with zero pitches. Caller is responsible for re-filling
// rests / shifting the measure afterwards (normalizeMeasureRests).
export function deleteSelectedPitches(
  notes: NoteEvent[],
  byEvent: Map<string, Set<number> | 'all'>,
): NoteEvent[] {
  const out: NoteEvent[] = []
  for (const ev of notes) {
    const sel = byEvent.get(ev.id)
    if (!sel) { out.push(ev); continue }
    if (ev.type !== 'note' || sel === 'all') continue  // rest selected, or whole note removed
    const pitches = ev.pitches.filter((_, i) => !sel.has(i))
    if (pitches.length > 0) out.push({ ...ev, pitches })
    // else: every pitch removed → drop the event entirely
  }
  return out
}

// Grouping offered for a selection of two or more events (the Select tool's tuplet button).
export const TUPLET_PRESETS: { played: number; inSpaceOf: number; label: string }[] = [
  { played: 3, inSpaceOf: 2, label: 'triplet (3:2)' },
  { played: 5, inSpaceOf: 4, label: 'quintuplet (5:4)' },
  { played: 6, inSpaceOf: 4, label: 'sextuplet (6:4)' },
  { played: 7, inSpaceOf: 8, label: 'septuplet (7:8)' },
]

export type MeasureNotesEdit = { partId: string; measureId: string; notes: NoteEvent[] }

// Score-wide selection operations, shared by every editor that hosts the Select tool. Each
// returns plain data (events / `APPLY_MEASURE_NOTES` edits) so the caller dispatches one undo step.

// The selected material in score order, for the clipboard: whole rests and fully-selected
// notes as-is; a partially-selected chord keeps only its selected pitches.
export function selectedEvents(score: Score, sel: Set<string>): NoteEvent[] {
  const byEvent = selectionByEvent(sel)
  const events: NoteEvent[] = []
  for (const part of score.parts) {
    for (const measure of part.measures) {
      for (const ev of measure.notes) {
        const s = byEvent.get(ev.id)
        if (!s) continue
        if (ev.type === 'rest' || s === 'all') { events.push(ev); continue }
        const pitches = ev.pitches.filter((_, i) => s.has(i))
        if (pitches.length) events.push({ ...ev, pitches })
      }
    }
  }
  return events
}

// Remove the selected noteheads (emptied chords drop out) and shift the rest of each measure
// left — no in-place rests.
export function deleteSelectionEdits(score: Score, sel: Set<string>): MeasureNotesEdit[] {
  const byEvent = selectionByEvent(sel)
  const edits: MeasureNotesEdit[] = []
  for (const part of score.parts) {
    for (let mIdx = 0; mIdx < part.measures.length; mIdx++) {
      const measure = part.measures[mIdx]
      if (!measure.notes.some(n => byEvent.has(n.id))) continue
      const notes = normalizeMeasureRests(deleteSelectedPitches(measure.notes, byEvent), effectiveTimeSigAt(part.measures, mIdx, score.globalTimeSig), measure.id)
      edits.push({ partId: part.id, measureId: measure.id, notes })
    }
  }
  return edits
}

// Re-pitch every selected notehead with `fn`; `newKeys` re-keys the selection after each chord
// re-sorts so the same physical heads stay selected.
export function moveSelectionEdits(score: Score, sel: Set<string>, fn: (pitch: Pitch) => Pitch): { edits: MeasureNotesEdit[]; newKeys: string[] } {
  const byEvent = selectionByEvent(sel)
  const edits: MeasureNotesEdit[] = []
  const newKeys: string[] = []
  for (const part of score.parts) {
    for (const measure of part.measures) {
      if (!measure.notes.some(n => byEvent.has(n.id))) continue
      const res = moveSelectedPitches(measure.notes, byEvent, fn)
      edits.push({ partId: part.id, measureId: measure.id, notes: res.notes })
      newKeys.push(...res.newKeys)
    }
  }
  return { edits, newKeys }
}

// Every notehead (and rest) in the score.
export function allSelectionKeys(score: Score): Set<string> {
  const keys = new Set<string>()
  for (const part of score.parts) {
    for (const measure of part.measures) {
      for (const ev of measure.notes) {
        if (ev.type === 'rest') { keys.add(selKey(ev.id)); continue }
        ev.pitches.forEach((_, i) => keys.add(selKey(ev.id, i)))
      }
    }
  }
  return keys
}

// Selection sets are rebuilt from scratch on every contribution, so identity is never a
// useful signal. Compare by content before storing one in state.
export function sameSelection(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const k of a) if (!b.has(k)) return false
  return true
}
