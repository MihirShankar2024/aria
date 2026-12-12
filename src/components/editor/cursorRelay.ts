// Page view draws one canvas per system, each holding only that system's measures, while the
// keyboard cursor lives inside a single canvas. When the cursor needs a bar that another system
// draws (→ past the last bar on the line, auto-advance out of a full bar, a bar re-flowing onto the
// next line as it widens), the canvas posts a handoff here and the canvas that draws that bar
// adopts it. ScoreEditor holds the one pending handoff.

/** Where the cursor lands inside the target bar. */
export type CursorLanding =
  /** On its first event, or the bar's head when it is empty (→ / auto-advance). */
  | { kind: 'first' }
  /** On its last event, or the end slot when it is empty (←). */
  | { kind: 'last' }
  /** On the end slot, where the next note would be appended. */
  | { kind: 'endSlot' }
  /** On a specific event. */
  | { kind: 'anchor'; id: string }

export interface CursorHandoff {
  /** The canvas's part (the treble part for a grand staff). */
  partId: string
  /** Whole-part measure index (not an index into any one system). */
  measureIndex: number
  land: CursorLanding
  stepsDown: number
  stave?: 'treble' | 'bass'
}

export interface CursorRelay {
  pending: CursorHandoff | null
  send: (handoff: CursorHandoff) => void
  /** The target canvas took `handoff` over; clears it so no later canvas adopts it again. */
  accept: (handoff: CursorHandoff) => void
}

/** Inset of the bar-head and end-slot cursor positions from the barlines, px. */
export const CURSOR_SLOT_INSET = 16

export interface CursorSpot { x: number; anchorId: string | undefined; atEnd: boolean }

/**
 * Resolve a landing to a cursor position in bar `measureIndex` (an index into this canvas's
 * layout). Null only for an anchor that isn't drawn in that bar.
 */
export function landInMeasure(
  notes: readonly { id: string; cx: number; measureIndex: number }[],
  bar: { x: number; width: number },
  measureIndex: number,
  land: CursorLanding,
): CursorSpot | null {
  const inBar = notes.filter(n => n.measureIndex === measureIndex).sort((a, b) => a.cx - b.cx)
  const head = bar.x + CURSOR_SLOT_INSET
  const endSlot = bar.x + bar.width - CURSOR_SLOT_INSET
  switch (land.kind) {
    case 'first': {
      const first = inBar[0]
      return first ? { x: first.cx, anchorId: first.id, atEnd: false } : { x: head, anchorId: undefined, atEnd: false }
    }
    case 'last': {
      const last = inBar[inBar.length - 1]
      return last ? { x: last.cx, anchorId: last.id, atEnd: false } : { x: endSlot, anchorId: undefined, atEnd: true }
    }
    case 'endSlot':
      return { x: endSlot, anchorId: undefined, atEnd: true }
    case 'anchor': {
      const note = inBar.find(n => n.id === land.id)
      return note ? { x: note.cx, anchorId: note.id, atEnd: false } : null
    }
  }
}

/** The landing that keeps a cursor where it is when its bar moves to another canvas. */
export function landingFor(cursor: { anchorId?: string; atEnd?: boolean }): CursorLanding {
  if (cursor.anchorId) return { kind: 'anchor', id: cursor.anchorId }
  return cursor.atEnd ? { kind: 'endSlot' } : { kind: 'first' }
}

// Scrolling content under a still pointer can raise mousemove events with no pointer motion.
// Mouse movement takes the keyboard cursor away (mouse has priority), so a scroll that brings a
// handed-off cursor into view must not count as movement. Every listener sees the same verdict
// for one event, however many canvases ask.
const verdicts = new WeakMap<MouseEvent, boolean>()
let lastX = Number.NaN
let lastY = Number.NaN

/** True when the pointer actually moved since the previous mousemove. */
export function isRealPointerMove(e: MouseEvent): boolean {
  const known = verdicts.get(e)
  if (known !== undefined) return known
  const moved = e.screenX !== lastX || e.screenY !== lastY
  lastX = e.screenX
  lastY = e.screenY
  verdicts.set(e, moved)
  return moved
}

/** Count `e` as real pointer movement: a mousemove re-sent after an in-staff wheel scroll moved
 * the content under the pointer — a deliberate mouse action, so the hover should follow it. */
export function markRealPointerMove(e: MouseEvent): void {
  verdicts.set(e, true)
}
