import { describe, it, expect } from 'vitest'
import { r, key } from '../rational'
import {
  buildColumns,
  minWidthOf,
  columnIndex,
  ACC_GAP,
  SPACING_EXPONENT,
  type ColumnExtent,
} from './columns'

// A plain notehead with no accidentals: 10px wide, nothing hanging to the left.
const head = (num: number, den = 1, accLeft = 0, rightExt = 10): ColumnExtent => ({
  onset: r(num, den),
  accLeft,
  rightExt,
})

/** dx of the column at a given onset, or undefined when no such column exists. */
const dxAt = (cols: ReturnType<typeof buildColumns>, num: number, den = 1): number | undefined =>
  cols.columns.find(c => key(c.onset) === key(r(num, den)))?.dx

describe('buildColumns', () => {
  it('gives the same x to the same onset regardless of which part contributed it', () => {
    // Part A: a whole note. Part B: four quarters. Part C: a half then two quarters.
    const a = [head(0)]
    const b = [head(0), head(1), head(2), head(3)]
    const c = [head(0), head(2), head(3)]

    const cols = buildColumns([a, b, c], r(4), 400)

    expect(cols.columns.map(x => key(x.onset))).toEqual(['0/1', '1/1', '2/1', '3/1'])
    // Beats 2 and 3 exist because B and C put them there; A's single note does not suppress them.
    expect(dxAt(cols, 2)).toBeGreaterThan(dxAt(cols, 1)!)
    expect(dxAt(cols, 3)).toBeGreaterThan(dxAt(cols, 2)!)
  })

  it('is order-independent — parts may be supplied in any order', () => {
    const a = [head(0), head(2)]
    const b = [head(0), head(1), head(2), head(3)]
    expect(buildColumns([a, b], r(4), 400)).toEqual(buildColumns([b, a], r(4), 400))
  })

  it('takes the widest glyph reach at a shared onset', () => {
    const plain = [head(0), head(1)]
    // Same beats, but this part has a double-flat hanging 14px left of the head on beat 2.
    const withAccidental = [head(0), head(1, 1, 14)]

    const cols = buildColumns([plain, withAccidental], r(4), 400)
    const merged = buildColumns([withAccidental], r(4), 400)

    // The shared column must clear the fatter accidental, so the floor matches the accidental part's.
    expect(cols.minWidth).toBe(merged.minWidth)
  })

  it('places tuplets between the beats they subdivide, with no common grid', () => {
    // Straight eighths against triplet eighths in one beat: 1/2 and 1/3, 2/3 coexist directly.
    const straight = [head(0), head(1, 2)]
    const triplet = [head(0), head(1, 3), head(2, 3)]

    const cols = buildColumns([straight, triplet], r(1), 200)

    expect(cols.columns.map(c => key(c.onset))).toEqual(['0/1', '1/3', '1/2', '2/3'])
    const xs = cols.columns.map(c => c.dx)
    expect(xs).toEqual([...xs].sort((p, q) => p - q))
  })

  it('emits monotonic non-decreasing dx', () => {
    const cols = buildColumns([[head(0), head(1, 4), head(1, 2), head(3, 4), head(1)]], r(2), 300)
    const xs = cols.columns.map(c => c.dx)
    for (let i = 1; i < xs.length; i++) expect(xs[i]).toBeGreaterThan(xs[i - 1])
  })
})

describe('spacing curve', () => {
  it('gives a long note more room than a short one, but sublinearly', () => {
    // 4/4: a half note (2 beats) then two quarters (1 beat each).
    const cols = buildColumns([[head(0), head(2), head(3)]], r(4), 400)
    const halfSpan = dxAt(cols, 2)! - dxAt(cols, 0)!
    const quarterSpan = dxAt(cols, 3)! - dxAt(cols, 2)!

    expect(halfSpan).toBeGreaterThan(quarterSpan)
    // Linear spacing would make this exactly 2. The curve compresses it towards 2^0.6 ≈ 1.516.
    expect(halfSpan / quarterSpan).toBeCloseTo(2 ** SPACING_EXPONENT, 5)
    expect(halfSpan / quarterSpan).toBeLessThan(2)
  })

  it('does not crush sixteenths against quarters the way linear spacing does', () => {
    // Three quarters then four sixteenths — the case where linear spacing leaves dead air on beat 1
    // and squeezes the run at the end.
    const cols = buildColumns(
      [[head(0), head(1), head(2), head(3), head(13, 4), head(7, 2), head(15, 4)]],
      r(4),
      400,
    )
    const quarterSpan = dxAt(cols, 1)! - dxAt(cols, 0)!
    const sixteenthSpan = dxAt(cols, 7, 2)! - dxAt(cols, 13, 4)!

    // Linear would be 4x. The curve keeps it near 4^0.6 ≈ 2.3.
    expect(quarterSpan / sixteenthSpan).toBeCloseTo(4 ** SPACING_EXPONENT, 5)
  })

  it('fills the available note area, reserving the last note its own space before the barline', () => {
    // Four equal quarters, so four equal springs: the last note sits three quarters of the way in
    // and the remaining quarter is its duration's worth of room before the barline. Engravers do
    // not jam the final note against the barline, so the trailing gap is a spring, not just a rod.
    const cols = buildColumns([[head(0), head(1), head(2), head(3)]], r(4), 400)
    expect(cols.columns.map(c => c.dx)).toEqual([0, 100, 200, 300])
  })
})

describe('rods', () => {
  it('never lets a column fall inside its neighbour, even in a too-narrow measure', () => {
    const extents = [head(0), head(1, 4), head(1, 2), head(3, 4)]
    const cols = buildColumns([extents], r(1), 10) // absurdly tight

    for (let i = 1; i < cols.columns.length; i++) {
      const gap = cols.columns[i].dx - cols.columns[i - 1].dx
      expect(gap).toBeGreaterThanOrEqual(10 + ACC_GAP)
    }
  })

  it('reports a minWidth that is exactly enough to avoid collisions', () => {
    const extents = [head(0), head(1), head(2)]
    const min = minWidthOf([extents])
    // 3 heads at 10px + 2 inter-column gaps of 8px.
    expect(min).toBe(10 * 3 + ACC_GAP * 2)

    const cols = buildColumns([extents], r(3), min)
    for (let i = 1; i < cols.columns.length; i++) {
      expect(cols.columns[i].dx - cols.columns[i - 1].dx).toBeCloseTo(10 + ACC_GAP, 5)
    }
  })

  it('sizes the measure for the densest part, not the sparsest', () => {
    const whole = [head(0)]
    const sixteenths = [head(0), head(1, 4), head(1, 2), head(3, 4)]

    expect(minWidthOf([whole, sixteenths])).toBe(minWidthOf([sixteenths]))
    expect(minWidthOf([whole, sixteenths])).toBeGreaterThan(minWidthOf([whole]))
  })

  it('does not over-count voices that share an onset', () => {
    // Two voices striking beats 1 and 2 together: two columns, not four.
    const v1 = [head(0), head(1)]
    const v2 = [head(0), head(1)]
    expect(minWidthOf([v1, v2])).toBe(minWidthOf([v1]))
  })

  it('reserves left padding for a leading accidental', () => {
    const cols = buildColumns([[head(0, 1, 12), head(1)]], r(2), 300)
    expect(cols.leftPad).toBe(12)
    expect(cols.columns[0].dx).toBe(12)
  })
})

describe('degenerate input', () => {
  it('returns an empty table for a measure with no notes', () => {
    expect(buildColumns([], r(4), 400).columns).toEqual([])
    expect(buildColumns([[]], r(4), 400).columns).toEqual([])
    expect(minWidthOf([])).toBe(0)
  })

  it('returns an empty table for zero capacity', () => {
    expect(buildColumns([[head(0)]], r(0), 400).columns).toEqual([])
  })

  it('handles a single column', () => {
    const cols = buildColumns([[head(0)]], r(4), 400)
    expect(cols.columns).toEqual([{ onset: r(0), dx: 0 }])
    expect(cols.minWidth).toBe(10)
  })
})

describe('columnIndex', () => {
  it('maps exact onsets back to their position', () => {
    const cols = buildColumns([[head(0), head(1, 3), head(2, 3)]], r(1), 200)
    const idx = columnIndex(cols.columns)
    expect(idx.get(key(r(1, 3)))).toBe(1)
    expect(idx.get(key(r(2, 3)))).toBe(2)
    // 2/6 must resolve to the same column as 1/3 — r() normalises, so the key is canonical.
    expect(idx.get(key(r(2, 6)))).toBe(1)
  })
})
