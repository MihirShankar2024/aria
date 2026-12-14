import type { Score, Part, Measure, NoteEvent, Annotation } from '../../types/score'
import { getInstrument } from '../instruments'
import { transposeMeasuresForDisplay, transposeKeySigForDisplay } from '../transposition/transpose'
import { effectiveKeySig } from '../accidentals'

/** Semitone transposition of a part's instrument (0 for non-transposing); included so the model
 *  knows when to use pitchSpace:'written'. */
function transpositionOf(instrument: string): number {
  return getInstrument(instrument).transposition
}

/**
 * Which pitch space a part is presented to the AI in — the SAME space the user sees on the staff.
 * 'written' when the transposed view is on and the instrument transposes; otherwise 'concert'.
 * When 'written', the part's notes AND key signature in the snapshot are transposed for display, so
 * the model reads/composes/names in one space and never does semitone math itself (the executor
 * converts written pitches back to the concert store on the way in). Ids are preserved by the
 * transpose helpers, so id-based targeting (ties, articulations, delete) is unaffected.
 */
export function partDisplaySpace(instrument: string, transposedView: boolean): 'concert' | 'written' {
  return transposedView && transpositionOf(instrument) !== 0 ? 'written' : 'concert'
}

/** A part's measures in its displayed pitch space (written for a transposing part in transposed
 *  view, else the raw concert measures). Ids are preserved. */
function displayMeasures(score: Score, part: Part, transposedView: boolean): Measure[] {
  return partDisplaySpace(part.instrument, transposedView) === 'written'
    ? transposeMeasuresForDisplay(part.measures, part.instrument, score.globalKeySig)
    : part.measures
}

/** Extra part-level fields for a written (transposed-view) part: a flag the model reads, plus the
 *  part's base key signature already in its displayed space (overrides globalKeySig for this part). */
function displayKeyFields(score: Score, part: Part, transposedView: boolean): Record<string, unknown> {
  return partDisplaySpace(part.instrument, transposedView) === 'written'
    ? { displayPitch: 'written', keySig: transposeKeySigForDisplay(score.globalKeySig, part.instrument) }
    : {}
}

/** What the user currently has selected/targeted, so the model knows where to act by default. */
export interface AiSelection {
  partIds: string[]
  measureNumbers: number[]
  noteIds: string[]
  /** The keyboard cursor (insertion point), for resolving "here" when nothing is selected. */
  cursor?: { partId: string; measureNumber: number; eventId?: string }
}

// Compact AI-facing projections. We send the NATIVE structure with stable ids (so the model can
// target events precisely) — NOT a lossy MusicXML export. Manual-placement fields (GlyphOffset,
// TieCurveOverride, annotation pixel anchors) are deliberately omitted: the AI must never set them.

// Compact: fields at their default are OMITTED to save tokens (the model is told the defaults in the
// system prompt). Defaults — dots: 0, voice: 1, accidental: null, tied: false, no articulations.
interface AiEvent {
  id: string
  kind: 'note' | 'rest'
  voice?: 1 | 2
  duration: string
  dots?: number
  pitches?: { id: string; step: string; octave: number; accidental?: string }[]
  tied?: boolean
  articulations?: string[]
}

function projectEvent(e: NoteEvent): AiEvent {
  const base: AiEvent = { id: e.id, kind: e.type, duration: e.duration }
  if (e.voice !== 1) base.voice = e.voice
  if (e.dots) base.dots = e.dots
  if (e.articulations?.length) base.articulations = e.articulations.map(a => a.type)
  if (e.type === 'note') {
    base.pitches = e.pitches.map(p => p.accidental ? { id: p.id, step: p.step, octave: p.octave, accidental: p.accidental } : { id: p.id, step: p.step, octave: p.octave })
    if (e.tied) base.tied = true
  }
  return base
}

function projectAnnotation(a: Annotation): Record<string, unknown> {
  switch (a.kind) {
    case 'glyph': return { id: a.id, kind: 'glyph', symbolId: a.symbolId, measureId: a.anchor.measureId }
    case 'line': return { id: a.id, kind: 'line', lineType: a.lineType, measureId: a.anchor.measureId }
    case 'text': return { id: a.id, kind: 'text', text: a.text, measureId: a.anchor.measureId }
    case 'measureNumber': return { id: a.id, kind: 'measureNumber', measureId: a.anchor.measureId }
  }
}

function projectMeasure(m: import('../../types/score').Measure) {
  return {
    number: m.number,
    id: m.id,
    ...(m.timeSig ? { timeSig: m.timeSig } : {}),
    ...(m.keySig ? { keySig: m.keySig } : {}),
    notes: m.notes.map(projectEvent),
    ...(m.tuplets?.length ? { tuplets: m.tuplets.map(t => ({ id: t.id, played: t.played, inSpaceOf: t.inSpaceOf, memberIds: t.memberIds })) } : {}),
  }
}

const FULL_THRESHOLD = 20   // measures: send the whole score in full detail at or below this.
const FOCUS_PAD = 2         // bars of context on each side of the focus region.

export interface ScoreViewOpts {
  /** When nothing is selected, focus here (e.g. the last-edited region). 1-based measure numbers. */
  focusMeasures?: number[]
  /** Which pitch space the user is LOOKING at. 'written' = transposed view is on, so the AI should
   *  talk to the user in written pitch for transposing parts (the snapshot itself stays concert). */
  pitchDisplay?: 'concert' | 'written'
}

/**
 * Project the live `Score` into the compact JSON the model reads (VOLATILE — user message, not the
 * cached system prompt). Adaptive by size: small scores are sent in full; large scores send a
 * structural INDEX (parts + per-measure sig/key changes) plus full detail only for a FOCUS WINDOW
 * (selection ± context). The model calls `getMeasures` to read other bars on demand.
 */
export function scoreForAi(score: Score, selection: AiSelection, opts?: ScoreViewOpts): string {
  const measureCount = Math.max(0, ...score.parts.map(p => p.measures.length))
  // The user's on-screen view. 'written' → transposing parts are shown (and edited) in written pitch.
  const transposedView = (opts?.pitchDisplay ?? 'concert') === 'written'
  const head = { title: score.title, tempo: score.tempo, globalTimeSig: score.globalTimeSig, globalKeySig: score.globalKeySig, tempoChanges: score.tempoChanges, pitchDisplay: opts?.pitchDisplay ?? 'concert' }

  if (measureCount <= FULL_THRESHOLD) {
    return JSON.stringify({
      ...head,
      parts: score.parts.map(part => ({
        id: part.id, name: part.name, instrument: part.instrument, clef: part.clef, grandStaffPartnerId: part.grandStaffPartnerId,
        ...(transpositionOf(part.instrument) ? { transposition: transpositionOf(part.instrument) } : {}),
        ...displayKeyFields(score, part, transposedView),
        measures: displayMeasures(score, part, transposedView).map(projectMeasure),
        ties: (part.ties ?? []).map(t => ({ id: t.id, from: t.from, to: t.to })),
        annotations: (part.annotations ?? []).map(projectAnnotation),
      })),
      selection,
    })
  }

  // Large score: index + focus window.
  const focusSeed = selection.measureNumbers.length ? selection.measureNumbers
    : opts?.focusMeasures?.length ? opts.focusMeasures
    : [1, 2, 3, 4]
  const lo = Math.max(1, Math.min(...focusSeed) - FOCUS_PAD)
  const hi = Math.min(measureCount, Math.max(...focusSeed) + FOCUS_PAD)

  return JSON.stringify({
    ...head,
    view: 'scoped',
    note: `Large score: you see a structural index + full detail for bars ${lo}–${hi}. Call getMeasures(fromMeasure,toMeasure) to read other bars before editing them.`,
    focusWindow: { fromMeasure: lo, toMeasure: hi },
    parts: score.parts.map(part => {
      const dm = displayMeasures(score, part, transposedView)
      return {
        id: part.id, name: part.name, instrument: part.instrument, clef: part.clef, grandStaffPartnerId: part.grandStaffPartnerId,
        ...(transpositionOf(part.instrument) ? { transposition: transpositionOf(part.instrument) } : {}),
        ...displayKeyFields(score, part, transposedView),
        measureCount: part.measures.length,
        // per-measure changes only (sig/key) — gives the model the structure without every note.
        changes: dm.filter(m => m.timeSig || m.keySig).map(m => ({ number: m.number, ...(m.timeSig ? { timeSig: m.timeSig } : {}), ...(m.keySig ? { keySig: m.keySig } : {}) })),
        measures: dm.filter(m => m.number >= lo && m.number <= hi).map(projectMeasure),
        ties: (part.ties ?? []).map(t => ({ id: t.id, from: t.from, to: t.to })),
        annotations: (part.annotations ?? []).map(projectAnnotation),
      }
    }),
    selection,
  })
}

/**
 * The parts that exist in `after` but not `before`, projected so the model can immediately WRITE into
 * a part it just created. Part/measure ids are minted by the reducer at apply time, so `addPart` /
 * `addPianoPart` can't report them from the command layer — and the score snapshot is sent only once
 * (first user message), so without this echo the new staff is invisible for the rest of the prompt:
 * the model has no measureId to aim at and has to give up and ask the user to re-prompt.
 * Diffing by id covers both tools (and the grand staff's two parts) without special-casing names.
 */
export function describeNewParts(before: Score, after: Score, transposedView = false) {
  const had = new Set(before.parts.map(p => p.id))
  const fresh = after.parts.filter(p => !had.has(p.id))
  if (!fresh.length) return null
  return fresh.map(part => ({
    id: part.id, name: part.name, instrument: part.instrument, clef: part.clef,
    ...(part.grandStaffPartnerId ? { grandStaffPartnerId: part.grandStaffPartnerId } : {}),
    ...(transpositionOf(part.instrument) ? { transposition: transpositionOf(part.instrument) } : {}),
    ...displayKeyFields(after, part, transposedView),
    // Fresh bars are empty, so ids + numbers are all the model needs to target them. Capped like the
    // snapshot's index mode: beyond that, getMeasures reads the rest on demand.
    measures: part.measures.slice(0, FULL_THRESHOLD).map(m => ({ id: m.id, number: m.number })),
    ...(part.measures.length > FULL_THRESHOLD
      ? { measureCount: part.measures.length, note: `Showing the first ${FULL_THRESHOLD} bars; call getMeasures for ids beyond bar ${FULL_THRESHOLD}.` }
      : {}),
  }))
}

/**
 * Project a single measure by id from the (working) score, so an edit tool can echo the bar's
 * resulting content back to the model. Without this, the model only sees the original snapshot plus
 * terse {ok, placedId} results across a multi-turn edit — so it can't tell a bar it already wrote is
 * now full, and re-places into it (notes get cloned; the second pass overflows). Returns null if the
 * part/measure is gone.
 */
export function projectMeasureById(score: Score, partId: string, measureId: string, transposedView = false) {
  const part = score.parts.find(p => p.id === partId)
  const mIdx = part?.measures.findIndex(m => m.id === measureId) ?? -1
  if (!part || mIdx < 0) return null
  const measure = part.measures[mIdx]
  // Echo the bar in the SAME space the snapshot uses, so a written part's echo matches its focus window.
  const dm = partDisplaySpace(part.instrument, transposedView) === 'written'
    ? transposeMeasuresForDisplay([measure], part.instrument, effectiveKeySig(part.measures, mIdx, score.globalKeySig))[0]
    : measure
  return projectMeasure(dm)
}

/** Full detail for a measure-number range (the `getMeasures` read tool). Written parts are projected
 *  in written pitch to match the focus window the model already holds. */
export function projectMeasures(score: Score, fromMeasure: number, toMeasure: number, partId?: string, transposedView = false) {
  return {
    parts: score.parts.filter(p => !partId || p.id === partId).map(part => {
      const dm = displayMeasures(score, part, transposedView)
      return {
        id: part.id, name: part.name,
        ...displayKeyFields(score, part, transposedView),
        measures: dm.filter(m => m.number >= fromMeasure && m.number <= toMeasure).map(projectMeasure),
      }
    }),
  }
}
