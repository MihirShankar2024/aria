/**
 * The print engraving profile: MuseScore's default page formatting, expressed for Aria's renderer.
 *
 * Aria draws notation with a 14px staff space — right for clicking, about twice the size of a
 * printed part. Rather than re-engrave at a different size (and drift from the editor's look),
 * the print engraver draws in exactly the editor's coordinate space and scales the whole page down
 * so one staff space measures MuseScore's default 1.75mm. Glyph shapes, stems, beams and line
 * weights therefore keep the editor's proportions; only the page formatting — margins, distances,
 * density, text — follows MuseScore.
 *
 * Every distance here is in STAFF SPACES (sp) unless named otherwise; `sp()` converts to the
 * engraver's virtual px (editor px). Text sizes are physical points on paper.
 */
import { STAFF_SPACE_PX, type SpacingProfile } from '../../vexflow/renderer'
import type { PageSizeId } from '../pageSize'

/** CSS px per millimetre (96dpi), the unit the browser's print pipeline works in. */
export const PX_PER_MM = 96 / 25.4

/** MuseScore's default staff space. */
export const STAFF_SPACE_MM = 1.75

/** Paper px per virtual (editor) px: 1.75mm ≈ 6.61px over a 14px editor space ≈ 0.472. */
export const PRINT_SCALE = (STAFF_SPACE_MM * PX_PER_MM) / STAFF_SPACE_PX

/**
 * Notation glyph size relative to VexFlow's default. VexFlow's glyphs are sized for 10px staff
 * spaces and Aria's are 14px, so 14/10 makes a notehead exactly fill a space (and stems 3.5 spaces
 * long) — the proportions of an engraved page. The editor keeps the defaults.
 */
export const PRINT_GLYPH_SCALE = STAFF_SPACE_PX / 10

/** Staff spaces → virtual px. */
export const sp = (spaces: number): number => spaces * STAFF_SPACE_PX

/** Physical points on paper → virtual px (so text prints at its true size after scaling). */
export const pt = (points: number): number => (points * 96) / 72 / PRINT_SCALE

/**
 * Size multiplier for the editor's text marks on paper. Editor text is sized in screen px against a
 * 14px staff space; at the page scale its 16px default would print at ~5.6pt. Mapping that default
 * to MuseScore's 11pt expression text keeps every text mark's relative size (a 22px heading prints
 * at ~15pt, an 18px tempo at ~12pt) while making them readable.
 */
export const PRINT_TEXT_SCALE = pt(11) / 16

/** Millimetres on paper → virtual px. */
export const mm = (millimetres: number): number => (millimetres * PX_PER_MM) / PRINT_SCALE

/** Paper sizes in mm. */
export const PAPER_MM: Record<Exclude<PageSizeId, 'fit'>, { w: number; h: number }> = {
  letter: { w: 215.9, h: 279.4 },
  a4: { w: 210, h: 297 },
}

/** MuseScore default page and score style. */
export const PRINT_STYLE = {
  /** Page margins, all four sides. */
  marginMm: 15,
  /** Top line of a page's first system sits at least this far below the margin (staffUpperBorder). */
  staffUpperBorder: 7,
  /** Bottom line of a page's last system sits at least this far above the margin (staffLowerBorder). */
  staffLowerBorder: 7,
  /** Bottom line → next top line between different instruments of one system (staffDistance). */
  staffDistance: 6.5,
  /** Bottom line → next top line inside a grand staff (akkoladeDistance). */
  akkoladeDistance: 6.5,
  /** Bottom line of one system → top line of the next (minSystemDistance / maxSystemDistance). */
  minSystemDistance: 8.5,
  maxSystemDistance: 15,
  /** Clearance kept between the ink of neighbouring staves when content forces them apart. */
  inkClearance: 1,
  /** Height of the title frame at the top of page 1 (MuseScore's default vertical box). */
  titleFrame: 10,
  /** Title frame bottom → top line of the first system (frameSystemDistance). */
  frameSystemDistance: 7,
  /** First-system indent before the staves begin, on top of the instrument-name column. */
  firstSystemIndent: 5,
  /** Gap between an instrument name's right edge and the system's bracket. */
  nameGap: 1,
  /** Room reserved left of the staves for a bracket/brace. */
  bracketWidth: 1.5,
} as const

/** Text styles, in points. */
export const PRINT_TEXT = {
  family: 'Lora, "Times New Roman", Times, serif',
  titlePt: 22,
  instrumentPt: 12,
  tempoPt: 12,
  measureNumberPt: 8,
  pageNumberPt: 8,
} as const

/**
 * Horizontal density. Measures are sized by duration (each note gets the room its length wants, on
 * the same sublinear curve the column solver distributes by) rather than by the editor's roomy
 * fixed minimum, then justified to the system width by the shared layout pass.
 */
export const PRINT_SPACING: SpacingProfile = Object.freeze({
  minNoteArea: sp(4),
  maxNoteArea: 100_000,
  snapStep: 1,
  spacingFactor: 1.15,
  blend: 0,
  notePad: sp(1.3),
  postDecorPad: sp(1.2),
  decorAllowance: false,
  beamAwareExtents: true,
  durationUnit: sp(3.6),
})
