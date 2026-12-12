import type { LineAnnotationType } from '../../types/score'

/**
 * Geometry builders for stretchable line/bracket annotations. Each builder takes the start
 * and end points (already resolved to canvas px) and returns SVG primitives the overlay
 * layer renders. Lines are drawn freeform between two user-dragged endpoints — the same model
 * professional engravers use for hairpins, octave lines, endings, pedal brackets, and gliss.
 */

export interface LineShape {
  /** Polylines / lines drawn as <path> stroke data (no fill). */
  paths: { d: string; dashed?: boolean; width?: number }[]
  /** Bravura glyph labels positioned at a point (e.g. the "8va" prefix). */
  glyphs?: { x: number; y: number; text: string; size: number }[]
  /** Plain text labels (e.g. "1." for endings). */
  texts?: { x: number; y: number; text: string; size: number; italic?: boolean }[]
}

const HOOK = 10 // vertical hook length for brackets/octave/pedal/endings

// SMuFL octave-prefix glyphs.
const OTTAVA_ALTA = String.fromCodePoint(0xe511)    // "8va" above
const OTTAVA_BASSA = String.fromCodePoint(0xe51c)   // "8vb" below (ottavaBassaVb)

/**
 * Default end endpoint (relative to the measure-left origin) for a freshly spawned line mark.
 * Most are a horizontal 80px span; glissando spawns at a 45° diagonal with the left end lower
 * (so it reads as a rising gesture before the user adjusts it).
 */
export function defaultLineEnd(type: LineAnnotationType, dx: number, dy: number): { endDX: number; endDY: number } {
  if (type === 'gliss') return { endDX: dx + 70, endDY: dy - 70 } // 45°, left side lower
  return { endDX: dx + 80, endDY: dy }
}

/**
 * Hairpin mouth half-height, px: a crescendo opens to 16px — about 1.15 staff spaces, the height
 * MuseScore and Gould use — however long it is. Short hairpins keep a ~30° wedge so they still read
 * as wedges; without the cap a long hairpin grew a mouth several staves tall.
 */
export const HAIRPIN_HALF_OPENING = 8

/** Smallest / largest hairpin mouth (full height, px) the box drag or opening handle can set. */
export const HAIRPIN_MIN_OPENING = 6
export const HAIRPIN_MAX_OPENING = 56

export function clampHairpinOpening(h: number): number {
  return Math.min(HAIRPIN_MAX_OPENING, Math.max(HAIRPIN_MIN_OPENING, h))
}

/**
 * Full mouth height (px) a hairpin of length `len` is drawn with: its own `opening` when set, else
 * the standard one (a ~30° wedge capped at 2 × HAIRPIN_HALF_OPENING).
 */
export function hairpinOpening(opening: number | undefined, len: number): number {
  return opening ?? 2 * Math.min(len * Math.tan((15 * Math.PI) / 180), HAIRPIN_HALF_OPENING)
}

/** Options for drawing a mark somewhere other than the editor (print). Omitted = editor. */
export interface LineShapeOptions {
  /** Size multiplier for Bravura labels ("8va", trill) and their offsets from the line. */
  glyphScale?: number
  /** Size multiplier for text labels ("1.", "2."). */
  textScale?: number
  /**
   * The part of a mark that falls on one system when the mark crosses a line break: `t0..t1` of
   * the whole (0 = start, 1 = end), and whether it continues before/after this piece. A
   * continuing end drops its closing hook; a continuation repeats an ottava's label; a hairpin
   * piece opens only by its share of the full opening.
   */
  segment?: { t0: number; t1: number; continuesBefore: boolean; continuesAfter: boolean }
  /** Hairpin mouth, full height px (LineAnnotation.opening). Omitted = the standard opening. */
  opening?: number
}

export function buildLineShape(
  type: LineAnnotationType,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  opts: LineShapeOptions = {},
): LineShape {
  const len = Math.hypot(x2 - x1, y2 - y1)
  const gs = opts.glyphScale ?? 1
  const ts = opts.textScale ?? 1
  const seg = opts.segment
  const before = seg?.continuesBefore ?? false
  const after = seg?.continuesAfter ?? false
  switch (type) {
    case 'gliss':
      return { paths: [{ d: `M ${x1} ${y1} L ${x2} ${y2}`, width: 1.5 }] }

    case 'trillExt':
      // A continuation carries on the wavy line without restating "tr".
      return before
        ? { paths: [{ d: `M ${x1} ${y1} L ${x2} ${y1}`, dashed: true, width: 1.5 }] }
        : {
            paths: [{ d: `M ${x1 + 16 * gs} ${y1} L ${x2} ${y1}`, dashed: true, width: 1.5 }],
            glyphs: [{ x: x1, y: y1 + 6 * gs, text: String.fromCodePoint(0xe566), size: 22 * gs }],
          }

    // Hairpins: a symmetric wedge about the start→end axis. It opens at ~30° until its mouth
    // reaches HAIRPIN_HALF_OPENING, then keeps that height however long it is. A piece of a split
    // hairpin opens linearly by its share (t0..t1) of the whole.
    case 'cresc':
    case 'decresc': {
      const ux = len ? (x2 - x1) / len : 1
      const uy = len ? (y2 - y1) / len : 0
      const px = -uy, py = ux            // unit perpendicular to the axis
      // A user-set opening is used as given (they sized it by eye); the default keeps the short-wedge cap.
      const half = opts.opening !== undefined ? opts.opening / 2 : undefined
      const full = half ?? (seg ? HAIRPIN_HALF_OPENING : Math.min(len * Math.tan((15 * Math.PI) / 180), HAIRPIN_HALF_OPENING))
      const open = (t: number) => full * (type === 'cresc' ? t : 1 - t)
      const h1 = open(seg ? seg.t0 : 0)
      const h2 = open(seg ? seg.t1 : 1)
      return {
        paths: [
          { d: `M ${x1 + px * h1} ${y1 + py * h1} L ${x2 + px * h2} ${y2 + py * h2}` },
          { d: `M ${x1 - px * h1} ${y1 - py * h1} L ${x2 - px * h2} ${y2 - py * h2}` },
        ],
      }
    }

    case 'ottava8va': // "8va" + dashed line + down hook at the end
    case 'ottava8vb': { // "8vb" + dashed line + up hook at the end
      const hook = type === 'ottava8va' ? HOOK : -HOOK
      const label = type === 'ottava8va' ? OTTAVA_ALTA : OTTAVA_BASSA
      return {
        paths: [{ d: `M ${x1 + 22 * gs} ${y1} L ${x2} ${y1}${after ? '' : ` L ${x2} ${y1 + hook}`}`, dashed: true }],
        glyphs: [{ x: x1, y: y1 + 6 * gs, text: label, size: 22 * gs }],
      }
    }

    case 'ending1': // solid bracket: down hook, span, down hook + "1." label
    case 'ending2': { // open bracket on the right (no closing hook) + "2." label
      const startHook = before ? `M ${x1} ${y1}` : `M ${x1} ${y1 + HOOK} L ${x1} ${y1}`
      const endHook = type === 'ending1' && !after ? ` L ${x2} ${y1 + HOOK}` : ''
      return {
        paths: [{ d: `${startHook} L ${x2} ${y1}${endHook}` }],
        texts: before ? [] : [{ x: x1 + 6 * ts, y: y1 + 14 * ts, text: type === 'ending1' ? '1.' : '2.', size: 13 * ts }],
      }
    }

    case 'pedalBracket': // down hook, horizontal span, down hook
      return {
        paths: [{ d: `M ${x1} ${before ? y1 + HOOK : y1} L ${x1} ${y1 + HOOK} L ${x2} ${y1 + HOOK}${after ? '' : ` L ${x2} ${y1}`}` }],
      }

    default: {
      const _exhaustive: never = type
      void _exhaustive
      void len
      return { paths: [] }
    }
  }
}
