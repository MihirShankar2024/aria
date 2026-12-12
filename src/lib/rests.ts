import type { Duration, NoteEvent, Rest, TimeSig, Tuplet, VoiceNumber } from '../types/score'
import { measureCapacity, noteBeatDuration } from './beats'

/**
 * Beat-aware rest grouping engine.
 *
 * Replaces runs of consecutive rests with the canonical set of rest symbols that
 * REVEALS the beat structure (per docs/notation-engraving-spec.md): combine rests
 * within a beat, never across a stronger beat boundary, dotted rests only in
 * compound meter. See `normalizeMeasureRests` for the entry point.
 *
 * All arithmetic is done in SIXTEENTH units (integers) to avoid float drift:
 * a quarter note = 4 units, an eighth = 2, a sixteenth = 1.
 */

const U = 4 // sixteenth units per quarter-beat

// Rest symbol for an exact duration in sixteenth units.
// Dotted entries (3, 6, 12) are only emitted in compound meter.
const REST_BY_UNITS: Record<number, { duration: Duration; dots: number }> = {
  16: { duration: 'whole', dots: 0 },
  12: { duration: 'half', dots: 1 },
  8: { duration: 'half', dots: 0 },
  6: { duration: 'quarter', dots: 1 },
  4: { duration: 'quarter', dots: 0 },
  3: { duration: 'eighth', dots: 1 },
  2: { duration: 'eighth', dots: 0 },
  1: { duration: 'sixteenth', dots: 0 },
}
const DOTTED_UNITS = new Set([12, 6, 3])

export function isCompound(timeSig: TimeSig): boolean {
  return timeSig.beatType === 8 && timeSig.beats % 3 === 0 && timeSig.beats >= 6
}

function isRepresentable(units: number, compound: boolean): boolean {
  if (!(units in REST_BY_UNITS)) return false
  if (compound) {
    // Compound meter allows dotted values, but a rest may never be longer than
    // one dotted-quarter beat — rests fill beat-by-beat so the compound pulse
    // (the 3+3 grouping) stays visible. So {dotted-quarter, quarter, dotted-eighth, eighth, sixteenth}.
    return units <= 6
  }
  // Simple meter: no dotted rest values (they obscure beat location).
  return !DOTTED_UNITS.has(units)
}

// How to divide the whole measure into its notated beats.
function beatGroupFactors(nBeats: number): number[] {
  switch (nBeats) {
    case 1: return []
    case 2: return [2]
    case 3: return [3]
    case 4: return [2, 2]
    default: return [nBeats]
  }
}

// How to subdivide one beat down to the sixteenth grid.
function beatSubFactors(beatUnits: number, compound: boolean): number[] {
  if (compound) {
    // dotted-quarter beat (6 units): triple into eighths, then duple to sixteenths
    const factors = [3]
    let len = beatUnits / 3
    while (len > 1) { factors.push(2); len /= 2 }
    return factors
  }
  // simple beat: halve down to the sixteenth grid
  const factors: number[] = []
  let len = beatUnits
  while (len > 1) { factors.push(2); len /= 2 }
  return factors
}

/**
 * Metric grid: maps each boundary position (in sixteenth units) to its level.
 * Lower level = stronger boundary. The measure start is level 0.
 */
export function buildGrid(timeSig: TimeSig): { grid: Map<number, number>; capacityUnits: number } {
  const capacityUnits = Math.round(measureCapacity(timeSig) * U)
  const compound = isCompound(timeSig)
  const nBeats = compound ? timeSig.beats / 3 : timeSig.beats
  const beatUnits = capacityUnits / nBeats
  const factors = [...beatGroupFactors(nBeats), ...beatSubFactors(beatUnits, compound)]

  const grid = new Map<number, number>()
  const setMin = (pos: number, level: number) => {
    const cur = grid.get(pos)
    if (cur === undefined || level < cur) grid.set(pos, level)
  }

  const subdivide = (start: number, end: number, fs: number[], level: number) => {
    setMin(start, level)
    if (fs.length === 0) return
    const [f, ...rest] = fs
    const step = (end - start) / f
    for (let k = 0; k < f; k++) subdivide(start + k * step, start + (k + 1) * step, rest, level + 1)
  }
  subdivide(0, capacityUnits, factors, 0)
  return { grid, capacityUnits }
}

// Strongest (lowest-level) grid boundary strictly inside (start, end).
// Ties resolve to the earliest position.
export function strongestInterior(
  grid: Map<number, number>,
  start: number,
  end: number,
): { pos: number; level: number } | null {
  let best: { pos: number; level: number } | null = null
  for (const [pos, level] of grid) {
    if (pos <= start || pos >= end) continue
    if (!best || level < best.level || (level === best.level && pos < best.pos)) {
      best = { pos, level }
    }
  }
  return best
}

// One emitted rest: its value plus where it starts, in sixteenth units from the measure start.
// The start position is what makes its id reproducible (see `makeRest`).
interface Piece { duration: Duration; dots: number; start: number }

// Decompose silence over [start, end) (sixteenth units) into canonical rest values.
function notateGap(
  start: number,
  end: number,
  grid: Map<number, number>,
  compound: boolean,
): Piece[] {
  const span = end - start
  if (span <= 0) return []

  const interior = strongestInterior(grid, start, end)
  const startLevel = grid.get(start) ?? Number.MAX_SAFE_INTEGER

  // A single rest is allowed when its value exists AND it doesn't swallow a
  // boundary stronger than the one it starts on (that would hide a beat).
  if (isRepresentable(span, compound) && (interior === null || interior.level > startLevel)) {
    return [{ ...REST_BY_UNITS[span], start }]
  }

  if (interior !== null) {
    return [
      ...notateGap(start, interior.pos, grid, compound),
      ...notateGap(interior.pos, end, grid, compound),
    ]
  }

  // Fallback (not reachable for standard meters): peel off the largest value.
  for (const units of [16, 12, 8, 6, 4, 3, 2, 1]) {
    if (units <= span && isRepresentable(units, compound)) {
      return [{ ...REST_BY_UNITS[units], start }, ...notateGap(start + units, end, grid, compound)]
    }
  }
  return []
}

/**
 * Mint a rest with a REPRODUCIBLE id: `<prefix>:r<startUnits>`, where `startUnits` is its offset in
 * sixteenths from the measure start. Callers pass a prefix identifying the measure and voice, so
 * the id is a pure function of (where this rest sits) — no randomness.
 *
 * This matters because the reducer must be a pure function of (score, action): the AI pipeline
 * applies each staged action THREE times — onto the agent loop's working copy (whose ids the model
 * is told about and then targets in later calls), again to build the review preview, and again on
 * approve. Minting with `crypto.randomUUID()` handed out a different id per replay, so a rest the
 * model had been shown and then targeted (`placeRest near:`, `replaceWithRest`) resolved fine on
 * the working copy and silently no-opped on approval — the user approved a batch and quietly did
 * not get that edit. Same defect the `seed`/`idsFrom` machinery fixed for parts and measures.
 *
 * Uniqueness holds because at most one rest can begin at a given offset within one voice's
 * timeline, and the prefix separates voices and measures.
 *
 * Rests are created with voice 1; callers that build a specific voice (see `normalizeRestsByVoice`)
 * re-stamp the voice on the result.
 */
function makeRest(prefix: string, { duration, dots, start }: Piece): Rest {
  return { id: `${prefix}:r${start}`, type: 'rest', duration, dots, voice: 1 }
}

/**
 * Rewrite a measure's event list so that every run of consecutive rests is
 * expressed in canonical, beat-revealing form. Notes are preserved untouched
 * (same identity and order); only rest runs are recomputed. Total duration is
 * invariant, so note positions and measure fullness are unchanged.
 *
 * `idPrefix` scopes the reproducible ids of the rests this emits (see `makeRest`) — pass something
 * that identifies the measure and voice being normalized. The default is only for callers that
 * read the SHAPE of the result and discard it (e.g. `measureRestsAreCanonical`); anything that
 * persists the result must pass a real prefix or rests from different bars will share ids.
 */
export function normalizeMeasureRests(notes: NoteEvent[], timeSig: TimeSig, idPrefix = 'rest'): NoteEvent[] {
  const { grid, capacityUnits } = buildGrid(timeSig)
  const compound = isCompound(timeSig)
  const result: NoteEvent[] = []

  // A rest carrying an articulation (e.g. a fermata over a rest) is a meaningful authored
  // event: keep it intact like a note instead of coalescing/re-notating its run, so the mark
  // (and the rest's identity) survives normalization.
  const isFixed = (ev: NoteEvent) => ev.type === 'note' || (ev.articulations?.length ?? 0) > 0

  let offset = 0 // sixteenth units from measure start
  let i = 0
  while (i < notes.length) {
    const ev = notes[i]
    if (isFixed(ev)) {
      result.push(ev)
      offset += Math.round(noteBeatDuration(ev) * U)
      i++
      continue
    }

    // Maximal run of consecutive plain (unarticulated) rests.
    const runStart = offset
    let j = i
    while (j < notes.length && notes[j].type === 'rest' && !isFixed(notes[j])) {
      offset += Math.round(noteBeatDuration(notes[j]) * U)
      j++
    }
    const runEnd = offset

    // Entire-measure silence → a single whole-rest glyph (only when the whole
    // rest's value equals the measure, i.e. capacity of 4 quarter-beats).
    if (runStart === 0 && runEnd === capacityUnits && i === 0 && j === notes.length && capacityUnits === 16) {
      result.push(makeRest(idPrefix, { duration: 'whole', dots: 0, start: 0 }))
    } else {
      for (const piece of notateGap(runStart, Math.min(runEnd, capacityUnits), grid, compound)) {
        result.push(makeRest(idPrefix, piece))
      }
    }
    i = j
  }

  return result
}

// ── per-voice application ───────────────────────────────────────────────────

const VOICES: readonly VoiceNumber[] = [1, 2]

/**
 * A voice carrying tuplet members is EXEMPT from rest canonicalization: the rules above assume a
 * dyadic beat grid, which doesn't hold inside a tuplet. `normalizeRestsByVoice` and
 * `findRestViolations` share this predicate so the enforcer and the checker can never disagree
 * about which voices are in scope.
 */
function isExempt(ofVoice: NoteEvent[], tuplets?: Tuplet[]): boolean {
  if (!tuplets?.length) return false
  const inTuplet = new Set(tuplets.flatMap(t => t.memberIds))
  return ofVoice.some(ev => inTuplet.has(ev.id))
}

/**
 * Canonicalize a measure's rests one voice at a time. Rest grouping walks a single linear
 * timeline, so it MUST run per voice — otherwise it would merge/mis-group rests from two
 * interleaved voices. Each voice is normalized independently and the result re-stamped with its
 * voice (rests minted inside `normalizeMeasureRests` default to voice 1). The flat array comes
 * back grouped voice-1-then-voice-2; renderer/ties don't depend on cross-voice order, and
 * within-voice order is preserved.
 *
 * `idPrefix` should identify the MEASURE (the reducer passes `measure.id`); this scopes each
 * voice's rest ids under it, so a rest's id is a pure function of (measure, voice, position) and
 * stays identical across the AI pipeline's three replays of the same action.
 */
export function normalizeRestsByVoice(notes: NoteEvent[], ts: TimeSig, tuplets?: Tuplet[], idPrefix = 'rest'): NoteEvent[] {
  const out: NoteEvent[] = []
  for (const v of VOICES) {
    const ofVoice = notes.filter(n => n.voice === v)
    if (ofVoice.length === 0) continue
    if (isExempt(ofVoice, tuplets)) { out.push(...ofVoice); continue }
    for (const ev of normalizeMeasureRests(ofVoice, ts, `${idPrefix}:v${v}`)) {
      out.push(ev.voice === v ? ev : { ...ev, voice: v })
    }
  }
  return out
}

/**
 * Voices whose rests are NOT in canonical form — empty means the measure satisfies the rest
 * invariant. This is the assertion side of `normalizeRestsByVoice`: used to verify that a batch of
 * edits (notably the AI's staged batch) left every bar it touched legal, and to target a repair.
 */
export function findRestViolations(notes: NoteEvent[], ts: TimeSig, tuplets?: Tuplet[]): VoiceNumber[] {
  const bad: VoiceNumber[] = []
  for (const v of VOICES) {
    const ofVoice = notes.filter(n => n.voice === v)
    if (ofVoice.length === 0 || isExempt(ofVoice, tuplets)) continue
    if (!measureRestsAreCanonical(ofVoice, ts)) bad.push(v)
  }
  return bad
}

/**
 * True when `notes` is ALREADY in canonical rest form for `timeSig` — i.e. it is a fixed point of
 * `normalizeMeasureRests`, which is canonical and idempotent by construction. Defining the check
 * this way means there is no second copy of the grouping rules to drift out of sync with the
 * engine: whatever `normalizeMeasureRests` considers correct is, by definition, what passes.
 *
 * Compares SHAPE — the (type, duration, dots) sequence — not identity, because normalization mints
 * fresh ids for the rests it emits. Expects a SINGLE voice's events (see `findRestViolations`).
 */
export function measureRestsAreCanonical(notes: NoteEvent[], timeSig: TimeSig): boolean {
  const normalized = normalizeMeasureRests(notes, timeSig)
  if (normalized.length !== notes.length) return false
  return notes.every((ev, i) => {
    const n = normalized[i]
    return ev.type === n.type && ev.duration === n.duration && (ev.dots ?? 0) === (n.dots ?? 0)
  })
}

/**
 * Replace a set of marked events (notes and/or rests) with beat-correct rests
 * IN PLACE, preserving every other note's position. Marked notes become rests of
 * identical duration, then the whole measure's rest runs are re-grouped per the
 * notation rules. Returns the rewritten event list plus the ids of the resulting
 * rests that occupy the marked region (used to highlight them red for an undo-able
 * "confirm collapse" step). Marked rests are folded into that region by overlap.
 */
export function applyRestErase(
  notes: NoteEvent[],
  markedIds: Set<string>,
  timeSig: TimeSig,
  idPrefix = 'rest',
): { notes: NoteEvent[]; redRestIds: string[] } {
  // Marked span union, in sixteenth units.
  const spans: Array<[number, number]> = []
  let off = 0
  for (const ev of notes) {
    const dur = Math.round(noteBeatDuration(ev) * U)
    if (markedIds.has(ev.id)) spans.push([off, off + dur])
    off += dur
  }

  // Replace marked notes with placeholder rests of equal duration; keep the rest. These are
  // scratch: the normalization below re-groups every plain rest run and mints the surviving ids,
  // so these carry the erased note's own id only to stay deterministic and collision-free.
  const intermediate: NoteEvent[] = notes.map(ev =>
    markedIds.has(ev.id) && ev.type === 'note'
      ? makeRest(`${idPrefix}:erase:${ev.id}`, { duration: ev.duration, dots: ev.dots, start: 0 })
      : ev,
  )

  const result = normalizeMeasureRests(intermediate, timeSig, idPrefix)

  // Collect rests whose span intersects the marked union.
  const intersects = (s: number, e: number) => spans.some(([a, b]) => s < b && a < e)
  const redRestIds: string[] = []
  let o = 0
  for (const ev of result) {
    const dur = Math.round(noteBeatDuration(ev) * U)
    if (ev.type === 'rest' && intersects(o, o + dur)) redRestIds.push(ev.id)
    o += dur
  }

  return { notes: result, redRestIds }
}

/**
 * Pad a measure's remaining capacity with rests, then canonicalise.
 *
 * Computes the trailing gap (capacity − occupied), appends plain rests that sum
 * exactly to it (integer sixteenth units, so no float drift), then runs
 * `normalizeMeasureRests` to merge them into the canonical beat-revealing form
 * (e.g. a leftover beat after a half note becomes a half rest, not four 16ths).
 * Returns the input unchanged when the measure is already full (or overfull).
 */
export function fillMeasureWithRests(notes: NoteEvent[], timeSig: TimeSig, idPrefix = 'rest'): NoteEvent[] {
  const occupied = notes.reduce((sum, n) => sum + noteBeatDuration(n), 0)
  let units = Math.round((measureCapacity(timeSig) - occupied) * U)
  if (units <= 0) return notes

  // The padding rests are scratch — the normalization below re-groups the whole trailing run and
  // mints the ids that actually survive. `pad` keys them by position so they stay deterministic.
  const padded = [...notes]
  let pad = Math.round(occupied * U)
  for (const u of [16, 8, 4, 2, 1]) {           // whole, half, quarter, eighth, sixteenth
    const { duration, dots } = REST_BY_UNITS[u]
    while (units >= u) { padded.push(makeRest(`${idPrefix}:pad`, { duration, dots, start: pad })); units -= u; pad += u }
  }
  return normalizeMeasureRests(padded, timeSig, idPrefix)
}
