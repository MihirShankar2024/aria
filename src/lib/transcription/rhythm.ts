import type { Duration, TimeSig } from '../../types/score'
import { buildGrid, isCompound, strongestInterior } from '../rests'

/**
 * Beat-hierarchy decomposition of one sounding NOTE span within a single measure
 * (docs/beat-hierarchy-spec.md, docs/tie-rules-spec.md). The rest engine (`rests.ts`) answers the
 * same question for silence; notes differ in that dotted values are allowed where they keep the
 * beat visible. All positions are integer SIXTEENTH units from the measure start (the same grid
 * `rests.ts` uses), and the caller has already split the span at barlines.
 *
 * The spec's worked examples are not perfectly self-consistent, so these are the rules, chosen to
 * reproduce its intent (show the beat; ties over confusing dotted values):
 *
 *  1. A span starting ON a beat is one note when the value exists and it crosses no boundary
 *     STRONGER than the one it starts on (crossing an equal-level beat is fine: 3/4 beat 2 → half).
 *     Exception: in simple meter a note on the beat just before the half-bar may cross the
 *     half-bar if it ends within the following beat (4/4 beat 2 → dotted quarter).
 *  2a. Exception: a one-beat note on the half-beat is a single quarter ("8 q 8") unless it would
 *     cross the half-bar of 4/4.
 *  2. Otherwise a span starting OFF the beat (syncopation) is cut at every beat it crosses. The first piece
 *     is decomposed within its beat; the beat-aligned remainder may not use dotted values in
 *     simple meter, so the beats stay visible (4/4 beat 2.5 for 2 beats → 8th + quarter + 8th).
 *  3. Within a beat, a value may not swallow a boundary stronger than its start (16th on "e"
 *     then 8th, not a dotted 8th).
 *  Anything else splits at the strongest interior boundary and recurses.
 */

export interface SpanPiece {
  start: number       // sixteenth units from the measure start
  units: number
  duration: Duration
  dots: number
}

const NOTE_BY_UNITS: Record<number, { duration: Duration; dots: number }> = {
  24: { duration: 'whole', dots: 1 },
  16: { duration: 'whole', dots: 0 },
  12: { duration: 'half', dots: 1 },
  8: { duration: 'half', dots: 0 },
  6: { duration: 'quarter', dots: 1 },
  4: { duration: 'quarter', dots: 0 },
  3: { duration: 'eighth', dots: 1 },
  2: { duration: 'eighth', dots: 0 },
  1: { duration: 'sixteenth', dots: 0 },
}

export function splitNoteSpan(start: number, end: number, timeSig: TimeSig): SpanPiece[] {
  const { grid, capacityUnits } = buildGrid(timeSig)
  const compound = isCompound(timeSig)
  const nBeats = compound ? timeSig.beats / 3 : timeSig.beats
  const beatUnits = capacityUnits / nBeats
  // The half-bar boundary of a duple-grouped simple meter (4/4: beat 3); null elsewhere.
  const halfBar = !compound && nBeats === 4 ? capacityUnits / 2 : null

  const levelOf = (pos: number) => grid.get(pos) ?? Number.MAX_SAFE_INTEGER
  const onBeat = (pos: number) => pos % beatUnits === 0
  const piece = (s: number, e: number): SpanPiece => ({ start: s, units: e - s, ...NOTE_BY_UNITS[e - s] })
  const exists = (units: number, allowDots: boolean) =>
    units in NOTE_BY_UNITS && (allowDots || NOTE_BY_UNITS[units].dots === 0 || (compound && units % beatUnits === 0))

  const splitAtStrongest = (s: number, e: number, next: (a: number, b: number) => SpanPiece[]) => {
    const mid = strongestInterior(grid, s, e)
    if (!mid) return [piece(s, e)] // unreachable on a 16th grid; keeps the function total
    return [...next(s, mid.pos), ...next(mid.pos, e)]
  }

  // Rule 3: inside one beat.
  const withinBeat = (s: number, e: number): SpanPiece[] => {
    if (e <= s) return []
    const interior = strongestInterior(grid, s, e)
    if (exists(e - s, true) && (!interior || interior.level > levelOf(s))) return [piece(s, e)]
    return splitAtStrongest(s, e, withinBeat)
  }

  // Rules 1 & 2 (beat-aligned start). `allowDots` is false for a syncopated continuation.
  const fromBeat = (s: number, e: number, allowDots: boolean): SpanPiece[] => {
    if (e <= s) return []
    if (!onBeat(s)) return withinBeat(s, e)
    const interior = strongestInterior(grid, s, e)
    const crossesStronger = !!interior && interior.level < levelOf(s)
    const halfBarOk = halfBar !== null && interior?.pos === halfBar && s === halfBar - beatUnits && e < halfBar + beatUnits
    if (exists(e - s, allowDots) && (!crossesStronger || halfBarOk)) return [piece(s, e)]
    return splitAtStrongest(s, e, (a, b) => fromBeat(a, b, allowDots))
  }

  if (end <= start) return []
  if (onBeat(start)) return fromBeat(start, end, true)
  // Rule 2a: the classic "8 q 8" syncopation — a one-beat note on the half-beat may cross a weak
  // beat as a single quarter, but never the half-bar of 4/4.
  if (!compound && end - start === beatUnits && start % (beatUnits / 2) === 0 && exists(beatUnits, false)) {
    const interior = strongestInterior(grid, start, end)
    if (interior && interior.pos !== halfBar) return [piece(start, end)]
  }
  const nextBeat = (Math.floor(start / beatUnits) + 1) * beatUnits
  if (nextBeat >= end) return withinBeat(start, end)
  return [...withinBeat(start, nextBeat), ...fromBeat(nextBeat, end, false)]
}
