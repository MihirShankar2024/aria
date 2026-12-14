/**
 * Note-boundary scoring on the cleaned line in seconds (before quantizing), against the
 * synthesised (or hand-labelled) sounding notes.
 */

export interface TimedNote { midi: number; start: number; end: number }
export interface TruthNote extends TimedNote { articulated?: boolean }

export interface BoundaryScore {
  truth: number
  detected: number
  onsetHits: number            // truth onsets with a detected onset within ±ONSET_TOL
  /** Signed onset error (s, detected − truth) of every truth note found, on time or misplaced. */
  onsetErrs: number[]
  /** |end error| (s) of matched notes followed by silence (a gap ≥ 30 ms, or the last note). */
  offsetErrs: number[]
  /** Repeated same-pitch truth notes (articulated): how many got their own onset. */
  repeats: number
  repeatHits: number
  /** Extra detected notes, by where they sit in the truth note they overlap most. */
  edge: { attack: number; release: number; middle: number; spurious: number }
  /** Matched notes with the wrong pitch. */
  wrongPitch: number
}

export const ONSET_TOL = 0.05
const EDGE_ZONE = 0.12

export function scoreBoundaries(det: TimedNote[], truth: TruthNote[]): BoundaryScore {
  const used = new Set<number>()
  const match = new Map<number, number>()    // truth index → detected index
  // nearest-first one-to-one matching of onsets
  const pairs: [number, number, number][] = []
  truth.forEach((t, i) => det.forEach((d, j) => {
    const e = Math.abs(d.start - t.start)
    if (e <= ONSET_TOL) pairs.push([e, i, j])
  }))
  pairs.sort((a, b) => a[0] - b[0])
  for (const [, i, j] of pairs) if (!match.has(i) && !used.has(j)) { match.set(i, j); used.add(j) }

  const s: BoundaryScore = {
    truth: truth.length, detected: det.length, onsetHits: match.size, onsetErrs: [], offsetErrs: [],
    repeats: 0, repeatHits: 0, edge: { attack: 0, release: 0, middle: 0, spurious: 0 }, wrongPitch: 0,
  }
  truth.forEach((t, i) => {
    const j = match.get(i)
    if (i > 0 && truth[i - 1].midi === t.midi && t.articulated !== false) {
      s.repeats++
      if (j !== undefined) s.repeatHits++
    }
    if (j === undefined) return
    s.onsetErrs.push(det[j].start - t.start)
    if (det[j].midi !== t.midi) s.wrongPitch++
    const next = truth[i + 1]
    if (!next || next.start - t.end >= 0.03) s.offsetErrs.push(Math.abs(det[j].end - t.end))
  })
  const misplaced = new Set<number>()   // truth notes already claimed by an off-time detection
  det.forEach((d, j) => {
    if (used.has(j)) return
    let best = -1, ov = 0
    truth.forEach((t, i) => {
      const o = Math.min(d.end, t.end) - Math.max(d.start, t.start)
      if (o > ov) { ov = o; best = i }
    })
    if (best < 0) {
      // in a gap: a tail just after a note's end is a release; anything else is spurious
      const tailOf = truth.some(t => d.start >= t.end - 0.01 && d.start - t.end <= EDGE_ZONE)
      if (tailOf) s.edge.release++; else s.edge.spurious++
      return
    }
    const t = truth[best]
    // the same note with its onset > ONSET_TOL out: already an onset miss, not an extra note
    if (!match.has(best) && !misplaced.has(best) && t.midi === d.midi) { misplaced.add(best); s.onsetErrs.push(d.start - t.start); return }
    if (d.start - t.start < EDGE_ZONE) s.edge.attack++
    else if (t.end - d.end < EDGE_ZONE) s.edge.release++
    else s.edge.middle++
  })
  return s
}

export function f1(s: Pick<BoundaryScore, 'truth' | 'detected' | 'onsetHits'>): number {
  const p = s.detected ? s.onsetHits / s.detected : 1, r = s.truth ? s.onsetHits / s.truth : 1
  return p + r ? (2 * p * r) / (p + r) : 0
}

export const medianOf = (xs: number[]) => {
  if (!xs.length) return NaN
  const a = [...xs].sort((x, y) => x - y)
  const m = a.length >> 1
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}

export function emptyScore(): BoundaryScore {
  return { truth: 0, detected: 0, onsetHits: 0, onsetErrs: [], offsetErrs: [], repeats: 0, repeatHits: 0, edge: { attack: 0, release: 0, middle: 0, spurious: 0 }, wrongPitch: 0 }
}

export function addScore(a: BoundaryScore, b: BoundaryScore): BoundaryScore {
  return {
    truth: a.truth + b.truth, detected: a.detected + b.detected, onsetHits: a.onsetHits + b.onsetHits, onsetErrs: [...a.onsetErrs, ...b.onsetErrs],
    offsetErrs: [...a.offsetErrs, ...b.offsetErrs], repeats: a.repeats + b.repeats, repeatHits: a.repeatHits + b.repeatHits,
    edge: { attack: a.edge.attack + b.edge.attack, release: a.edge.release + b.edge.release, middle: a.edge.middle + b.edge.middle, spurious: a.edge.spurious + b.edge.spurious },
    wrongPitch: a.wrongPitch + b.wrongPitch,
  }
}
