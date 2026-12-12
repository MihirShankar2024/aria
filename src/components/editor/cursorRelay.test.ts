import { describe, it, expect } from 'vitest'
import { landInMeasure, landingFor, isRealPointerMove, CURSOR_SLOT_INSET } from './cursorRelay'

const bar = { x: 100, width: 200 }
// Bar 1 holds two notes, deliberately out of order; bar 0 and bar 2 hold one each.
const notes = [
  { id: 'b', cx: 220, measureIndex: 1 },
  { id: 'z', cx: 50, measureIndex: 0 },
  { id: 'a', cx: 140, measureIndex: 1 },
  { id: 'y', cx: 400, measureIndex: 2 },
]

describe('landInMeasure', () => {
  it('first: lands on the leftmost event of that bar only', () => {
    expect(landInMeasure(notes, bar, 1, { kind: 'first' })).toEqual({ x: 140, anchorId: 'a', atEnd: false })
  })

  it('first: an empty bar lands on its head, not the end slot', () => {
    expect(landInMeasure(notes, bar, 5, { kind: 'first' }))
      .toEqual({ x: bar.x + CURSOR_SLOT_INSET, anchorId: undefined, atEnd: false })
  })

  it('last: lands on the rightmost event, or the end slot of an empty bar', () => {
    expect(landInMeasure(notes, bar, 1, { kind: 'last' })).toEqual({ x: 220, anchorId: 'b', atEnd: false })
    expect(landInMeasure(notes, bar, 5, { kind: 'last' }))
      .toEqual({ x: bar.x + bar.width - CURSOR_SLOT_INSET, anchorId: undefined, atEnd: true })
  })

  it('endSlot: always the end slot, even with events in the bar', () => {
    expect(landInMeasure(notes, bar, 1, { kind: 'endSlot' }))
      .toEqual({ x: bar.x + bar.width - CURSOR_SLOT_INSET, anchorId: undefined, atEnd: true })
  })

  it('anchor: finds the event in that bar, null when it is not drawn there', () => {
    expect(landInMeasure(notes, bar, 1, { kind: 'anchor', id: 'b' })).toEqual({ x: 220, anchorId: 'b', atEnd: false })
    expect(landInMeasure(notes, bar, 1, { kind: 'anchor', id: 'y' })).toBeNull()
  })
})

describe('landingFor', () => {
  it('keeps an anchored cursor on its event, an end-slot cursor on the end slot', () => {
    expect(landingFor({ anchorId: 'n1', atEnd: false })).toEqual({ kind: 'anchor', id: 'n1' })
    expect(landingFor({ atEnd: true })).toEqual({ kind: 'endSlot' })
    expect(landingFor({})).toEqual({ kind: 'first' })
  })
})

describe('isRealPointerMove', () => {
  // Only the screen position matters; a plain object stands in for the DOM event (node env).
  const move = (x: number, y: number) => ({ screenX: x, screenY: y }) as MouseEvent

  it('a move to the same screen point (content scrolled under a still pointer) is not real', () => {
    expect(isRealPointerMove(move(10, 20))).toBe(true)
    expect(isRealPointerMove(move(10, 20))).toBe(false)
    expect(isRealPointerMove(move(11, 20))).toBe(true)
  })

  it('every listener asking about one event gets the same answer', () => {
    const e = move(500, 500)
    expect(isRealPointerMove(e)).toBe(true)
    expect(isRealPointerMove(e)).toBe(true)
  })
})
