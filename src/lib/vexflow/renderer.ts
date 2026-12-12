import {
  Renderer,
  Stave,
  StaveNote,
  GhostNote,
  Voice,
  Formatter,
  Accidental as VexAccidental,
  Articulation,
  Dot,
  Modifier,
  Beam,
  Tuplet,
  Stem,
  StaveTie,
  StaveConnector,
  Barline,
  Metrics,
  MetricsDefaults,
  VexFlow,
} from 'vexflow'
import type { Measure, Note, Pitch, TimeSig, KeySig, Tie, Clef, NoteEvent, GlyphOffset, VoiceNumber, Tuplet as TupletDef, ArticulationType } from '../../types/score'
import { measureCapacity, measureCapacityR, measureBeatCount, occupiedVoices, voiceEvents, effectiveTimeSigAt, eventBeatsR, displayTupletRatio } from '../beats'
import { type Rational, r as rat, add as radd, key as rkey, toFloat } from '../rational'
import { newPitchId } from '../pitch'
import { LEDGER_REACH, LINE_SPACING } from './hitTest'
import { samePitch } from '../ties'
import { computeCurvePlacement } from './curvePlacement'
import { BEGIN_REPEAT_ROOM } from '../annotations/barGlyph'
import { buildColumns, minWidthOf, columnIndex, springSum, type ColumnExtent, type MeasureColumns } from './columns'

const NOTE_NAMES = ['C', 'D', 'E', 'F', 'G', 'A', 'B']

// Violet used to render an AI-proposed (staged, not-yet-accepted) note optimistically — the same
// hue as the editor's cursor/selection. Applied via StaveNote.setStyle so notehead, stem, flag,
// accidentals and dots all read as preview; cleared automatically once the edit is accepted/cancelled.
const PREVIEW_COLOR = 'rgb(139,92,246)'
const PREVIEW_STYLE = { fillStyle: PREVIEW_COLOR, strokeStyle: PREVIEW_COLOR } as const

// Paint the modifier just added to `stave` (key sig / time sig) violet when its measure's mark is
// staged by the AI. Stave.draw() renders each modifier via drawWithStyle(), which honors the
// modifier's own setStyle — so styling the last-added modifier tints exactly that glyph.
function markStavePreview(stave: Stave, on: boolean | undefined): void {
  if (!on) return
  const mods = stave.getModifiers()
  mods[mods.length - 1]?.setStyle(PREVIEW_STYLE)
}

// VexFlow's default accidental spacing is extremely tight (1px notehead gap, 3px between
// columns), so dense chord clusters where every tone carries an accidental collide and
// "bleed" into each other and the noteheads. Loosen it for legible, well-separated
// columns — VexFlow already arranges accidentals into Gould-style zig-zag columns; this
// just gives those columns room to breathe. Applied once at module load.
// H8 runtime logs confirm intra-chord accidental/head collisions in dense sharp
// stacks. Increase default accidental column separation and head clearance.
MetricsDefaults.Accidental.noteheadAccidentalPadding = 12
// Keep inter-accidental spacing close to default; the issue is head clearance.
MetricsDefaults.Accidental.accidentalSpacing = 7
MetricsDefaults.Accidental.leftPadding = 6

/**
 * Run `fn` with every notation glyph (noteheads, clefs, accidentals, rests, flags, signatures) and
 * every default stem drawn at `scale` × VexFlow's default size, then restore the defaults.
 *
 * VexFlow sizes glyphs for 10px staff spaces; Aria draws 14px spaces, so at the defaults a notehead
 * fills only ~70% of a space. The print engraver passes STAFF_SPACE_PX / 10 to get true engraving
 * proportions on paper without touching the editor. Glyph size is global VexFlow state, so this is
 * only safe around synchronous work — which engraving is — and the `finally` guarantees the editor
 * never inherits it. Font metrics are cached per element type, hence the cache clears.
 */
export function withGlyphScale<T>(scale: number, fn: () => T): T {
  const fontSize = MetricsDefaults.fontSize
  const stemHeight = VexFlow.STEM_HEIGHT
  MetricsDefaults.fontSize = fontSize * scale
  VexFlow.STEM_HEIGHT = stemHeight * scale
  Metrics.clear()
  try {
    return fn()
  } finally {
    MetricsDefaults.fontSize = fontSize
    VexFlow.STEM_HEIGHT = stemHeight
    Metrics.clear()
  }
}


// A slur between two different pitches anchored exactly at each notehead reads too
// steep. Ease both endpoints toward their shared midline so the lower end starts a
// little higher and the higher end a little lower — a gentler arc. Real ties (same
// pitch, near-flat already) are left untouched.
const SLUR_ENDPOINT_FLATTEN = 0.25
function flattenedEndpointYs(
  first: StaveNote,
  last: StaveNote,
  isTie: boolean,
  fromIdx: number,
  toIdx: number,
): { firstYs: number[]; lastYs: number[] } {
  const firstYs = first.getYs()
  const lastYs = last.getYs()
  if (isTie) return { firstYs, lastYs }
  const fY = firstYs[fromIdx]
  const lY = lastYs[toIdx]
  if (fY === undefined || lY === undefined || fY === lY) return { firstYs, lastYs }
  const mid = (fY + lY) / 2
  const newFirst = [...firstYs]
  const newLast = [...lastYs]
  newFirst[fromIdx] = fY + (mid - fY) * SLUR_ENDPOINT_FLATTEN
  newLast[toIdx] = lY + (mid - lY) * SLUR_ENDPOINT_FLATTEN
  return { firstYs: newFirst, lastYs: newLast }
}

// Layout constants
const R_ZERO = rat(0)
/**
 * Shared Stave construction options. Signature glyph widths scale with staff line spacing, so the
 * headless probe staves that MEASURE the note-start offset must use exactly the same options as the
 * staves that get drawn — otherwise the measured offset is wrong and every note shifts.
 */
const STAVE_OPTIONS = { spacingBetweenLinesPx: 14 }
/** The editor's staff space (distance between staff lines), px. */
export const STAFF_SPACE_PX = STAVE_OPTIONS.spacingBetweenLinesPx
const LEFT_MARGIN = 10
/** x of a system's first measure in the editor's canvases (renderStaff / renderGrandStaff). */
export const EDITOR_SYSTEM_X0 = LEFT_MARGIN
const RIGHT_MARGIN = 10
const NOTE_PAD = 24
const FIRST_MEASURE_ALLOWANCE = 130  // clef + key sig (up to 7 acc) + time sig
const KEY_CHANGE_ALLOWANCE = 80      // naturals + new accidentals on key change
const TIME_CHANGE_ALLOWANCE = 40     // time sig glyph on mid-score changes
const POST_DECOR_PAD = 16            // extra breathing room after key/time sig glyphs
const MIN_NOTE_AREA = 120
const MAX_NOTE_AREA = 400
const SNAP_STEP = 32
const SPACING_FACTOR = 1.5
const BLEND_FACTOR = 0.35
export const STAFF_HEIGHT = 208

/**
 * How generously measures are spaced horizontally. The editor and the print engraver lay out the
 * same music with the same column engine, but want different density: the editor wants roomy
 * measures that are easy to click into, paper wants MuseScore-like economy. Everything that decides
 * a measure's WIDTH (never a glyph's shape) lives here, so the two can differ without forking code.
 */
export interface SpacingProfile {
  /** Note-area floor for any measure, px. */
  minNoteArea: number
  /** Cap on a measure's preferred note area (never below its collision floor), px. */
  maxNoteArea: number
  /** Preferred widths round UP to a multiple of this, px (1 = no snapping). */
  snapStep: number
  /** Preferred width as a multiple of the collision floor. */
  spacingFactor: number
  /** 0..1: how far each measure's width is pulled toward the system's widest measure. */
  blend: number
  /** Trailing pad between the last column and the barline, px. */
  notePad: number
  /** Breathing room after clef/key/time glyphs, px. */
  postDecorPad: number
  /** Reserve the generous fixed signature allowance (editor) instead of only what is measured. */
  decorAllowance: boolean
  /**
   * Measure glyph extents with notes already beamed, as drawn — so beamed eighths are not sized for
   * flags they never show. Off for the editor (its layout predates this and must not change).
   */
  beamAwareExtents: boolean
  /**
   * Duration-driven spacing: px per unit of the columns' sublinear spring sum (a quarter note = 1
   * unit, see `springSum`). 0 disables it, leaving width to the collision floor and `minNoteArea`.
   */
  durationUnit: number
}

/** The editor's spacing. Omitting `spacing` anywhere means this — the editor never changes. */
export const EDITOR_SPACING: SpacingProfile = Object.freeze({
  minNoteArea: MIN_NOTE_AREA,
  maxNoteArea: MAX_NOTE_AREA,
  snapStep: SNAP_STEP,
  spacingFactor: SPACING_FACTOR,
  blend: BLEND_FACTOR,
  notePad: NOTE_PAD,
  postDecorPad: POST_DECOR_PAD,
  decorAllowance: true,
  beamAwareExtents: false,
  durationUnit: 0,
})

// Key signature: fifths → VexFlow key name
const FIFTHS_TO_KEY = ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#']
function fifthsToVexKey(fifths: number): string {
  return FIFTHS_TO_KEY[(fifths + 7) % 15] ?? 'C'
}

function snapUp(value: number, step: number): number {
  return Math.ceil(value / step) * step
}

// Visual center x of a note/rest glyph. getAbsoluteX() is the left anchor, which
// for rests sits to the left of the glyph; the bounding box gives the true center.
function glyphCenterX(vn: StaveNote): number {
  try {
    const bb = vn.getBoundingBox()
    if (bb) return bb.getX() + bb.getW() / 2
  } catch { /* fall back to anchor below */ }
  return vn.getAbsoluteX()
}

// Center of a note's primary notehead, deliberately excluding accidentals/dots so the
// cursor and arrow-key snapping target the head itself (notePx is the bare notehead
// width; getAbsoluteX is its left edge). Rests use glyphCenterX instead.
function noteheadCenterX(vn: StaveNote): number {
  try {
    const m = vn.getMetrics()
    return vn.getAbsoluteX() + (m.notePx ?? 0) / 2
  } catch {
    return vn.getAbsoluteX()
  }
}

/**
 * How far right of its rhythmic column a notehead's centre is drawn, px. Column offsets
 * (`MeasureColumns.columns[].dx`) place a note's tick context; the head's visual centre sits half a
 * notehead further on. That half-width scales with the glyph size, so it differs between the editor
 * and print — and a mark anchored to a column must add the CURRENT layout's value to land on the
 * head. Measured once per glyph size.
 */
const headOffsetCache = new Map<number, number>()
export function headCenterOffset(): number {
  const key = MetricsDefaults.fontSize as number
  const cached = headOffsetCache.get(key)
  if (cached !== undefined) return cached
  let offset = 0
  try {
    const stave = new Stave(0, 0, PROBE_WIDTH, STAVE_OPTIONS)
    const note = new StaveNote({ keys: ['b/4'], duration: 'q' })
    note.setStave(stave)
    const voice = new Voice({ numBeats: 1, beatValue: 4 }).addTickables([note])
    new Formatter().joinVoices([voice]).format([voice], 200)
    note.getTickContext().setX(0)
    // The glyph's own centre — what a user lines a mark up with — not `notePx`, which is padded.
    offset = note.getAbsoluteX() + note.getGlyphWidth() / 2 - stave.getNoteStartX()
  } catch { /* metrics unavailable: marks fall back to the column itself */ }
  headOffsetCache.set(key, offset)
  return offset
}

// Per-notehead anchor x for every pitch of a chord, aligned 1:1 with getYs().
// Seconds are displaced by ~a notehead width, which getAbsoluteX() reflects — so this
// captures the real side-by-side positions. Rests (no heads) fall back to the anchor.
function noteHeadXs(vn: StaveNote, ax: number): number[] {
  try {
    const heads = vn.noteHeads
    if (heads.length) return heads.map(h => h.getAbsoluteX())
  } catch { /* fall back to anchor below */ }
  return [ax]
}

// Horizontal extents of a note's full glyph — left-side accidentals/displaced heads,
// and right-side dots/displaced heads — relative to its notehead anchor (getAbsoluteX).
// Valid only after the owning voice has been formatted. Mirrors VexFlow's own
// xStart/xEnd computation in Note (modLeftPx + leftDisplacedHeadPx on the left, etc.).
function noteExtents(vn: StaveNote): { accLeft: number; rightExt: number } {
  try {
    const m = vn.getMetrics()
    return {
      accLeft: (m.modLeftPx ?? 0) + (m.leftDisplacedHeadPx ?? 0),
      rightExt: (m.notePx ?? 0) + (m.rightDisplacedHeadPx ?? 0) + (m.modRightPx ?? 0),
    }
  } catch {
    return { accLeft: 0, rightExt: 0 }
  }
}

/**
 * Glyph extents of every real note in a built measure, keyed by exact onset — one staff's
 * contribution to the system's shared column table.
 *
 * `noteExtents` reads VexFlow metrics, which only exist after formatting, so the voices are
 * formatted here against a probe stave. The probe uses STAVE_OPTIONS so its accidental column
 * layout matches what the draw pass will produce — the rods computed here decide the column
 * positions the draw pass then pins notes to, so the two must agree.
 */
function extentsOf(built: BuiltMeasure, clef: Clef, beamAware = false): ColumnExtent[] {
  if (built.realNotes.length === 0) return []
  try {
    const probe = new Stave(0, 0, PROBE_WIDTH, STAVE_OPTIONS)
    probe.addClef(clef)
    // A flagged stem-up note measures a whole glyph wider than a beamed one (the flag), but beamed
    // notes draw no flag. Beaming here exactly as `formatDrawCollect` does keeps the collision
    // floor honest; otherwise runs of eighths and sixteenths are sized for flags that never print.
    if (beamAware) beamLikeDrawPass(built)
    built.voices.forEach(v => {
      v.getTickables().forEach(t => t.setStave(probe))
      new Formatter().joinVoices([v]).format([v], PROBE_WIDTH)
    })
  } catch {
    // Metrics unavailable — fall back to zero extents so layout still proceeds.
    return built.onsets.map(onset => ({ onset, accLeft: 0, rightExt: 0 }))
  }
  return built.realNotes.map((vn, i) => {
    const { accLeft, rightExt } = noteExtents(vn)
    return { onset: built.onsets[i], accLeft, rightExt }
  })
}

/** Generate a built measure's beams the same way the draw pass does (per voice, per segment). */
function beamLikeDrawPass(built: BuiltMeasure): void {
  const multi = built.voices.length > 1
  built.voiceBeamGroups.forEach((segments, vi) =>
    segments.forEach(seg =>
      Beam.generateBeams(seg, multi ? { stemDirection: built.voiceNumbers[vi] === 1 ? Stem.UP : Stem.DOWN } : undefined),
    ),
  )
}

/**
 * Preferred note-area width for a measure, from its collision floor. Content-proportional: a busy
 * measure asks for more room than a sparse one, capped so no single measure runs away.
 */
function preferredWidth(min: number, sp: SpacingProfile, durationWidth = 0): number {
  const cap = Math.max(sp.maxNoteArea, Math.ceil(min))
  const wanted = Math.max(Math.ceil(min * sp.spacingFactor), Math.ceil(durationWidth), sp.minNoteArea)
  const preferred = snapUp(Math.min(wanted, cap), sp.snapStep)
  return Math.max(preferred, Math.ceil(min))
}

// Faint guide lines above and below the staff, so high/low notes are easy to aim at: the first
// three ledger positions always, at a light tint. The rest, out to the reachable limit
// (LEDGER_REACH), are fainter and grouped per side as <g class="vf-guides-far-{above|below}-{key}">;
// they start hidden and the editor reveals one side while the cursor is out there (see
// farGuideZone / index.css). `maxAbove`/`maxBelow` cap the count where another stave sits close
// (grand staff inner gap), so the two staves' guides never interleave.
const NEAR_GUIDES = 3
function drawLedgerGuides(
  ctx: ReturnType<InstanceType<typeof Renderer>['getContext']>,
  stave: Stave,
  { maxAbove = LEDGER_REACH, maxBelow = LEDGER_REACH, key = 0 }: { maxAbove?: number; maxBelow?: number; key?: number } = {},
): void {
  const x1 = stave.getNoteStartX()
  const x2 = stave.getX() + stave.getWidth()
  const stroke = (ln: number) => {
    const y = stave.getYForLine(ln)
    ctx.beginPath()
    ctx.moveTo(x1, y)
    ctx.lineTo(x2, y)
    ctx.stroke()
  }
  ctx.save()
  ctx.setLineWidth(1)
  ctx.setStrokeStyle('rgba(0,0,0,0.22)')
  for (let k = 1; k <= NEAR_GUIDES; k++) {
    if (k <= maxAbove) stroke(-k)
    if (k <= maxBelow) stroke(4 + k)
  }
  ctx.setStrokeStyle('rgba(0,0,0,0.08)')
  for (const [side, max, line] of [['above', maxAbove, (k: number) => -k], ['below', maxBelow, (k: number) => 4 + k]] as const) {
    if (max <= NEAR_GUIDES) continue
    ctx.openGroup(`guides-far-${side}-${key}`)
    for (let k = NEAR_GUIDES + 1; k <= max; k++) stroke(line(k))
    ctx.closeGroup()
  }
  ctx.restore()
}

/**
 * The clef/key/time glyphs a measure shows, as plain data. Extracted so the headless probe that
 * MEASURES the note-start offset and the pass that actually DRAWS the stave apply byte-identical
 * decorations — if they diverged, every note on that staff would sit at the wrong x.
 */
export interface StaveDecorSpec {
  clef?: Clef
  keySig?: { key: string; cancel?: string }   // cancel = courtesy naturals from the previous key
  timeSig?: string
}

/** Per-measure decorations from the effective-signature walk. */
export function decorSpecsFor(
  effKeySigs: KeySig[],
  effTimeSigs: TimeSig[],
  clef: Clef,
  /** The time signature in force before measure 0 (a continuing system); see `StaffSpec`. */
  carriedTimeSig?: TimeSig,
): StaveDecorSpec[] {
  return effKeySigs.map((curKey, i) => {
    const curTs = effTimeSigs[i]
    if (i === 0) {
      const sameMeter = !!carriedTimeSig && carriedTimeSig.beats === curTs.beats && carriedTimeSig.beatType === curTs.beatType
      return {
        clef,
        // Skip 'C' so C major doesn't draw an empty key signature.
        keySig: curKey.fifths !== 0 ? { key: fifthsToVexKey(curKey.fifths) } : undefined,
        timeSig: sameMeter ? undefined : `${curTs.beats}/${curTs.beatType}`,
      }
    }
    const prevKey = effKeySigs[i - 1]
    const prevTs = effTimeSigs[i - 1]
    const keyChanged = !!prevKey && prevKey.fifths !== curKey.fifths
    const tsChanged = !!prevTs && (prevTs.beats !== curTs.beats || prevTs.beatType !== curTs.beatType)
    return {
      keySig: keyChanged
        ? { key: fifthsToVexKey(curKey.fifths), cancel: fifthsToVexKey(prevKey.fifths) }
        : undefined,
      timeSig: tsChanged ? `${curTs.beats}/${curTs.beatType}` : undefined,
    }
  })
}

/**
 * Apply a decoration spec to a stave. The ONLY place addClef/addKeySignature/addTimeSignature is
 * called, so measurement and drawing can never drift apart. `onAdded` fires right after each glyph
 * so the draw pass can mark it as an AI preview (which reads the last-added modifier).
 */
export function applyStaveDecor(
  stave: Stave,
  spec: StaveDecorSpec,
  onAdded?: (kind: 'clef' | 'keySig' | 'timeSig') => void,
): void {
  if (spec.clef) {
    stave.addClef(spec.clef)
    onAdded?.('clef')
  }
  if (spec.keySig) {
    stave.addKeySignature(spec.keySig.key, spec.keySig.cancel)
    onAdded?.('keySig')
  }
  if (spec.timeSig) {
    stave.addTimeSignature(spec.timeSig)
    onAdded?.('timeSig')
  }
}

/**
 * Distance from a stave's left edge to where its notes begin, measured headlessly. `getNoteStartX()`
 * triggers `Stave.format()`, which is pure glyph-metric arithmetic and needs no render context.
 */
function probeNoteStartOffset(spec: StaveDecorSpec, staveWidth: number): number {
  const probe = new Stave(0, 0, staveWidth, STAVE_OPTIONS)
  applyStaveDecor(probe, spec)
  return probe.getNoteStartX()
}

function decorForMeasure(effKs: KeySig[], effTs: TimeSig[], i: number, isGrand: boolean): number {
  if (i === 0) return FIRST_MEASURE_ALLOWANCE + (isGrand ? 20 : 0) + POST_DECOR_PAD
  const prevKey = effKs[i - 1], curKey = effKs[i]
  const prevTs = effTs[i - 1], curTs = effTs[i]
  if (!prevKey || !curKey || !prevTs || !curTs) return 0
  const keyChanged = prevKey.fifths !== curKey.fifths
  const tsChanged  = prevTs.beats !== curTs.beats || prevTs.beatType !== curTs.beatType
  const hasDecor = keyChanged || tsChanged
  return (keyChanged ? KEY_CHANGE_ALLOWANCE : 0) + (tsChanged ? TIME_CHANGE_ALLOWANCE : 0) + (hasDecor ? POST_DECOR_PAD : 0)
}

/**
 * One staff as the layout pass sees it — exactly what will be drawn, in DISPLAY space.
 *
 * It must carry the display key signature, not the concert one: `StaffCanvas` renders
 * `transposeKeySigForDisplay(keySig, instrument)`, so a Bb trumpet in a sharp key draws a wider
 * signature than the flute above it. The measured note-start offset is only correct if the layout
 * pass sees the same signature the draw pass does.
 */
export interface StaffSpec {
  measures: Measure[]
  keySig: KeySig
  timeSig: TimeSig
  clef: Clef
  /** Grand-staff members carry the extra brace allowance on measure 0. */
  isGrand?: boolean
  /**
   * The time signature in force just before `measures[0]`, when this spec continues an earlier
   * system. Engraving convention restates clef and key at every system but the meter only where it
   * changes; set this (via `sliceStaffSpec`'s `restateTimeSig: false`) to follow it. Unset — the
   * editor's behaviour — restates everything.
   */
  carriedTimeSig?: TimeSig
  /**
   * Courtesy signatures at the END of the last measure, announcing a key or meter change that
   * begins the next system (engraving convention). Set by `sliceStaffSpec` in print mode only.
   */
  courtesy?: CourtesySpec
  /**
   * Ids of measures carrying a begin-repeat sign. When such a measure opens with a clef or
   * signature, the layout makes room for the repeat between them and the notes (engraving
   * convention), instead of letting it sit on top of the signature.
   */
  repeatBeginIds?: ReadonlySet<string>
}

/** Key and/or time signature printed at a system's end, ahead of a change on the next line. */
export interface CourtesySpec {
  keySig?: { key: string; cancel: string }
  timeSig?: string
}

/** A half-open measure-index range: `[start, end)`. */
export interface MeasureRange {
  start: number
  end: number
}

/**
 * Narrow a spec to one SYSTEM of a wrapped page layout.
 *
 * The subtlety is signature history: `effectiveKeySigAt` scans backwards for the nearest explicit
 * signature and falls back to the spec's global, so a naive `measures.slice(9)` would forget a key
 * change back at m5. Resolving the signatures IN FORCE at `range.start` and handing them over as the
 * slice's globals is exactly equivalent — and it means every downstream pass (layout, draw, the
 * canvas's own index math) sees a plain, self-contained array starting at index 0.
 *
 * A bonus falls out of the same move: with no index -1 to compare against, `decorSpecsFor` treats
 * the slice's first bar as a fresh start and re-states clef + key + time on it, which is precisely
 * what a new system must do.
 */
export function sliceStaffSpec(spec: StaffSpec, range: MeasureRange, opts: { restateTimeSig?: boolean } = {}): StaffSpec {
  const start = Math.max(0, range.start)
  const carriedTimeSig = opts.restateTimeSig === false
    ? (start > 0 ? effectiveTimeSigAt(spec.measures, start - 1, spec.timeSig) : spec.carriedTimeSig)
    : undefined
  return {
    ...spec,
    measures: spec.measures.slice(range.start, range.end),
    keySig: effectiveKeySigAt(spec.measures, start, spec.keySig),
    timeSig: effectiveTimeSigAt(spec.measures, start, spec.timeSig),
    carriedTimeSig,
    courtesy: opts.restateTimeSig === false ? courtesyAt(spec, range.end) : undefined,
  }
}

/** Courtesy signatures for a system ending just before measure `end`, if `end` changes key/meter. */
function courtesyAt(spec: StaffSpec, end: number): CourtesySpec | undefined {
  if (end <= 0 || end >= spec.measures.length) return undefined
  const nextKey = effectiveKeySigAt(spec.measures, end, spec.keySig)
  const lastKey = effectiveKeySigAt(spec.measures, end - 1, spec.keySig)
  const nextTs = effectiveTimeSigAt(spec.measures, end, spec.timeSig)
  const lastTs = effectiveTimeSigAt(spec.measures, end - 1, spec.timeSig)
  const out: CourtesySpec = {}
  if (nextKey.fifths !== lastKey.fifths) out.keySig = { key: fifthsToVexKey(nextKey.fifths), cancel: fifthsToVexKey(lastKey.fifths) }
  if (nextTs.beats !== lastTs.beats || nextTs.beatType !== lastTs.beatType) out.timeSig = `${nextTs.beats}/${nextTs.beatType}`
  return out.keySig || out.timeSig ? out : undefined
}

/** Apply courtesy signatures to the end of a stave. The only place end signatures are added. */
function applyCourtesy(stave: Stave, c: CourtesySpec): void {
  if (c.keySig) stave.setEndKeySignature(c.keySig.key, c.keySig.cancel)
  if (c.timeSig) stave.setEndTimeSignature(c.timeSig)
}

/** How much a stave's note area shrinks at its end when courtesy signatures are added, px. */
function probeCourtesyWidth(c: CourtesySpec): number {
  const plain = new Stave(0, 0, PROBE_WIDTH, STAVE_OPTIONS).getNoteEndX()
  const withEnd = new Stave(0, 0, PROBE_WIDTH, STAVE_OPTIONS)
  applyCourtesy(withEnd, c)
  return Math.max(0, plain - withEnd.getNoteEndX())
}

export interface BuildSystemLayoutOptions {
  /**
   * Justify to exactly this total width (page mode). Note areas are stretched — or compressed down
   * to, but never past, their collision floors — so the system's last barline lands on the page's
   * right edge. Omit for scroll mode, where width follows the music.
   */
  targetWidth?: number
  /** Horizontal density. Omitted = `EDITOR_SPACING`, so editor layouts are unaffected. */
  spacing?: SpacingProfile
}

/**
 * Resize `natural` so it sums to `budget`, never dropping any entry below `mins[i]`.
 *
 * Growing spreads the surplus proportionally (a roomy bar earns more of the slack than a cramped
 * one, which is what keeps justification from looking mechanical). Shrinking spreads the deficit
 * proportionally to each bar's SLACK — the room it has above its own collision floor — so tight
 * bars give up nothing and are never crushed. If the deficit exceeds the total slack the system
 * simply cannot fit, and every bar sits at its floor.
 */
function fitWidths(natural: number[], mins: number[], budget: number): number[] {
  const total = natural.reduce((a, b) => a + b, 0)
  if (natural.length === 0 || total <= 0) return natural
  const delta = budget - total
  if (Math.abs(delta) < 0.5) return natural

  if (delta > 0) return natural.map(w => w + (delta * w) / total)

  const slack = natural.map((w, i) => Math.max(0, w - mins[i]))
  const totalSlack = slack.reduce((a, b) => a + b, 0)
  if (totalSlack <= 0) return natural.map((w, i) => Math.max(w, mins[i]))
  const deficit = Math.min(-delta, totalSlack)
  return natural.map((w, i) => w - (deficit * slack[i]) / totalSlack)
}

export interface SystemLayout {
  measureCount: number
  /** Shared outer stave width per measure index, so barlines align across every staff. */
  staveWidths: number[]
  /** Shared distance from a stave's left edge to its note area, so notes align. */
  noteStartOffsets: number[]
  /** Shared note-area width per measure index — identical on every staff, by construction. */
  usableWidths: number[]
  /** Absolute x of each measure's left edge. */
  measureX: number[]
  /** The shared rhythmic grid per measure index — same onsets, same x, on every staff. */
  columns: MeasureColumns[]
  totalWidth: number
  /** Trailing pad the layout reserved before each barline; the draw pass formats inside it. */
  notePad: number
}

// Note-start depends only on left-side modifiers, so the probe's own width is irrelevant.
const PROBE_WIDTH = 500

/**
 * Compute the system-wide layout: one stave width, one note-start offset and one note-area width per
 * measure index, shared by every staff. This is what makes barlines AND notes line up vertically.
 *
 * Each column is still sized to its busiest content — only now "busiest" is taken across all staves.
 */
export function buildSystemLayout(staves: StaffSpec[], opts: BuildSystemLayoutOptions = {}): SystemLayout {
  const sp = opts.spacing ?? EDITOR_SPACING
  const measureCount = staves.reduce((mx, st) => Math.max(mx, st.measures.length), 0)
  if (measureCount === 0) {
    return { measureCount: 0, staveWidths: [], noteStartOffsets: [], usableWidths: [], measureX: [], columns: [], totalWidth: LEFT_MARGIN + RIGHT_MARGIN, notePad: sp.notePad }
  }

  const perStaff = staves.map(st => {
    const effTs = st.measures.map((_, i) => effectiveTimeSigAt(st.measures, i, st.timeSig))
    const effKs = st.measures.map((_, i) => effectiveKeySigAt(st.measures, i, st.keySig))
    const built = st.measures.map((m, i) => buildMeasure(m, effTs[i], st.clef))
    return {
      isGrand: !!st.isGrand,
      effTs,
      effKs,
      extents: built.map(b => extentsOf(b, st.clef, sp.beamAwareExtents)),
      capacities: built.map(b => b.capacity),
      decorSpecs: decorSpecsFor(effKs, effTs, st.clef, st.carriedTimeSig),
    }
  })

  // Cause B, step 1: at each measure index, pool every staff's onsets and glyph extents. The
  // resulting collision floor is the cross-staff UNION's floor — a bar holding a whole note in the
  // flute and sixteenths in the violin is sized for the violin, which per-part sizing never was.
  const extentsPerMeasure: ColumnExtent[][][] = []
  const capacities: Rational[] = []
  const mins: number[] = []
  for (let i = 0; i < measureCount; i++) {
    const pooled = perStaff.map(ps => ps.extents[i] ?? [])
    extentsPerMeasure.push(pooled)
    // Capacity is the meter, identical for every staff of a system; take the first that has one.
    capacities.push(perStaff.map(ps => ps.capacities[i]).find(c => c && c.num > 0) ?? R_ZERO)
    mins.push(minWidthOf(pooled))
  }

  const raws = mins.map((m, i) => {
    const durationWidth = sp.durationUnit > 0 ? sp.durationUnit * springSum(extentsPerMeasure[i], capacities[i]) : 0
    return m > 0 || durationWidth > 0 ? preferredWidth(m, sp, durationWidth) : sp.minNoteArea
  })
  const maxWidth = Math.max(...raws)
  let noteAreaWidths = raws.map((w, i) =>
    Math.max(Math.round(w + sp.blend * (maxWidth - w)), Math.ceil(mins[i])),
  )

  // Cause A: the shared note-start is the widest signature area any staff needs at this measure.
  const noteStartOffsets: number[] = []
  for (let i = 0; i < measureCount; i++) {
    let offset = 0
    for (const ps of perStaff) {
      const spec = ps.decorSpecs[i]
      if (spec) offset = Math.max(offset, probeNoteStartOffset(spec, PROBE_WIDTH))
    }
    noteStartOffsets.push(offset)
  }

  // The decoration allowance is a generous upper bound; the measured offset is the truth. Taking the
  // max of both keeps existing widths while guaranteeing the note area never shrinks when a real
  // seven-accidental signature outgrows the FIRST_MEASURE_ALLOWANCE guess.
  const overheads = noteAreaWidths.map((_, i) => {
    let allowance = 0
    if (sp.decorAllowance) {
      for (const ps of perStaff) allowance = Math.max(allowance, decorForMeasure(ps.effKs, ps.effTs, i, ps.isGrand))
    }
    return sp.notePad + Math.max(allowance, noteStartOffsets[i] + sp.postDecorPad)
  })

  // A begin repeat in a measure that opens with signatures goes after them: widen that measure's
  // signature area by the repeat's width (its notes start that much later; the note area is kept).
  // Every measure has a note-start offset (VexFlow's stave padding); "opens with signatures" means
  // more than a bare stave's.
  const bareOffset = probeNoteStartOffset({}, PROBE_WIDTH)
  for (let i = 0; i < measureCount; i++) {
    if (noteStartOffsets[i] <= bareOffset + 1) continue
    if (!staves.some(st => { const id = st.measures[i]?.id; return id !== undefined && st.repeatBeginIds?.has(id) })) continue
    noteStartOffsets[i] += BEGIN_REPEAT_ROOM
    overheads[i] += BEGIN_REPEAT_ROOM
  }

  // Page mode: the system must end on the page's right edge, so the note areas — the only elastic
  // part; signatures and padding are fixed cost — absorb the difference.
  if (opts.targetWidth !== undefined) {
    const fixed = LEFT_MARGIN + RIGHT_MARGIN + overheads.reduce((a, b) => a + b, 0)
    const fitted = fitWidths(noteAreaWidths, mins.map(Math.ceil), opts.targetWidth - fixed)
    // Round on the RUNNING TOTAL, not per measure: rounding each width independently would let
    // half-pixel errors accumulate and leave the closing barline visibly off the page edge. Each
    // width still lands within a pixel of its fitted value, well inside the collision slack.
    let exact = 0
    let rounded = 0
    noteAreaWidths = fitted.map(w => {
      exact += w
      const next = Math.round(exact) - rounded
      rounded += next
      return next
    })
  }

  // Courtesy signatures sit after the last measure's notes: the stave grows by their width, and
  // its note area stays exactly as wide as it would have been without them.
  const courtesyWidth = Math.max(0, ...staves.map(st => (st.courtesy ? probeCourtesyWidth(st.courtesy) : 0)))
  if (courtesyWidth > 0) overheads[measureCount - 1] += courtesyWidth
  if (courtesyWidth > 0 && opts.targetWidth !== undefined) {
    // Justification already ran on the old overhead; give the courtesy room back from the note
    // areas, never below their collision floors.
    noteAreaWidths = fitWidths(noteAreaWidths, mins.map(Math.ceil), noteAreaWidths.reduce((a, b) => a + b, 0) - courtesyWidth)
      .map(Math.round)
    const total = LEFT_MARGIN + RIGHT_MARGIN + overheads.reduce((a, b) => a + b, 0) + noteAreaWidths.reduce((a, b) => a + b, 0)
    noteAreaWidths[noteAreaWidths.length - 1] += opts.targetWidth - total   // absorb rounding
  }

  const staveWidths = noteAreaWidths.map((w, i) => w + overheads[i])

  // Measure the note area the same way the draw pass will, rather than assuming the end inset.
  // Because stave width AND note-start are both shared, this is identical on every staff — which is
  // exactly what lets one table of px offsets position notes on all of them.
  const usableWidths = staveWidths.map((width, i) => {
    const probe = new Stave(0, 0, width, STAVE_OPTIONS)
    probe.setNoteStartX(noteStartOffsets[i])
    const courtesy = i === measureCount - 1 ? courtesyWidth : 0
    return Math.max(probe.getNoteEndX() - probe.getNoteStartX() - sp.notePad - courtesy, 1)
  })

  // Cause B, step 2: solve each measure's shared rhythmic grid into its final note area.
  const columns = extentsPerMeasure.map((pooled, i) =>
    buildColumns(pooled, capacities[i], usableWidths[i]),
  )

  const measureX: number[] = []
  let x = LEFT_MARGIN
  for (const w of staveWidths) {
    measureX.push(x)
    x += w
  }

  return { measureCount, staveWidths, noteStartOffsets, usableWidths, measureX, columns, totalWidth: x + RIGHT_MARGIN, notePad: sp.notePad }
}

export function midiToPitch(midi: number): Pitch {
  const octave = Math.floor(midi / 12) - 1
  const semitone = midi % 12
  const chromatic = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6]
  const accidentals: Array<'sharp' | null> = [null, 'sharp', null, 'sharp', null, null, 'sharp', null, 'sharp', null, 'sharp', null]
  const step = NOTE_NAMES[chromatic[semitone]] as Pitch['step']
  return { id: newPitchId(), step, octave, accidental: accidentals[semitone] }
}

function pitchToVexKey(pitch: Pitch): string {
  const acc = pitch.accidental === 'sharp' ? '#' : pitch.accidental === 'flat' ? 'b' : ''
  return `${pitch.step}${acc}/${pitch.octave}`
}

function durationToVex(dur: NoteEvent['duration'], dots: number): string {
  const map: Record<string, string> = { whole: 'w', half: 'h', quarter: 'q', eighth: '8', sixteenth: '16' }
  return map[dur] + (dots > 0 ? 'd' : '')
}

function accidentalToVex(acc: Pitch['accidental']): string | null {
  const map: Record<string, string> = { sharp: '#', flat: 'b', natural: 'n', double_sharp: '##', double_flat: 'bb' }
  return acc ? (map[acc] ?? null) : null
}

// Each articulation maps to its real Bravura/SMuFL glyph codepoint. VexFlow's Articulation
// renders the type via the music font ONLY when it's a codepoint character — a glyph NAME is
// drawn as literal text ("articStaccatoAbove"). VexFlow's `Glyphs` enum isn't an ESM export,
// so the codepoints are inlined here (the names are noted alongside). The above/below variants
// flip the few asymmetric glyphs (fermata, marcato, staccatissimo); symmetric marks reuse one
// glyph. Keep in sync with ARTICULATIONS in DockPickers.tsx.
const cp = (code: number): string => String.fromCodePoint(code)
const ARTICULATION_GLYPHS: Record<ArticulationType, { above: string; below: string }> = {
  staccato: { above: cp(0xe4a2), below: cp(0xe4a3) }, // articStaccatoAbove / Below
  tenuto:   { above: cp(0xe4a4), below: cp(0xe4a5) }, // articTenutoAbove / Below
  accent:   { above: cp(0xe4a0), below: cp(0xe4a1) }, // articAccentAbove / Below
  marcato:  { above: cp(0xe4ac), below: cp(0xe4ad) }, // articMarcatoAbove / Below
  fermata:  { above: cp(0xe4c0), below: cp(0xe4c1) }, // fermataAbove / Below
  spiccato: { above: cp(0xe4a6), below: cp(0xe4a7) }, // articStaccatissimoAbove / Below
  upBow:    { above: cp(0xe612), below: cp(0xe612) }, // stringsUpBow
  downBow:  { above: cp(0xe610), below: cp(0xe610) }, // stringsDownBow
  lhPizz:   { above: cp(0xe633), below: cp(0xe633) }, // pluckedLeftHandPizzicato
  snapPizz: { above: cp(0xe631), below: cp(0xe630) }, // pluckedSnapPizzicatoAbove / Below
  open:     { above: cp(0xe614), below: cp(0xe614) }, // stringsHarmonic
}

// Which side an articulation sits on: fermata always above; otherwise it follows the event's
// stem side (voice 1 up → above, voice 2 down → below), per notation-engraving-spec §Stem.
function articulationPosition(event: NoteEvent, type: ArticulationType): number {
  if (type === 'fermata') return Modifier.Position.ABOVE
  return event.voice === 2 ? Modifier.Position.BELOW : Modifier.Position.ABOVE
}

// Attach an event's articulation marks as VexFlow modifiers (in event order, so geometry and
// offset application can zip back to event.articulations by filtering the modifier list).
function addArticulations(vn: StaveNote, event: NoteEvent): void {
  if (!event.articulations) return
  for (const art of event.articulations) {
    const pos = articulationPosition(event, art.type)
    const glyphName = pos === Modifier.Position.BELOW ? ARTICULATION_GLYPHS[art.type].below : ARTICULATION_GLYPHS[art.type].above
    const mod = new Articulation(glyphName)
    mod.setPosition(pos)
    vn.addModifier(mod)
  }
}

const GHOST_SLOTS: Array<{ dur: string; beats: number }> = [
  { dur: 'w', beats: 4 },
  { dur: 'h', beats: 2 },
  { dur: 'q', beats: 1 },
  { dur: '8', beats: 0.5 },
  { dur: '16', beats: 0.25 },
]

function buildGhostNotes(remainingBeats: number): GhostNote[] {
  const ghosts: GhostNote[] = []
  let left = remainingBeats
  for (const { dur, beats } of GHOST_SLOTS) {
    while (left >= beats - 0.001) {
      ghosts.push(new GhostNote({ duration: dur }))
      left -= beats
    }
  }
  return ghosts
}

function buildVexNote(event: NoteEvent, clef: Clef = 'treble'): StaveNote {
  if (event.type === 'rest') {
    // Center the rest on the clef's middle line: treble→b/4, bass→d/3, alto→c/4.
    // Using a single key for all clefs would float bass/alto rests off the staff.
    const restKey = clef === 'bass' ? 'd/3' : clef === 'alto' ? 'c/4' : 'b/4'
    const vn = new StaveNote({ keys: [restKey], duration: durationToVex(event.duration, event.dots) + 'r', clef })
    if (event.dots > 0) Dot.buildAndAttach([vn], { all: true })
    addArticulations(vn, event)
    return vn
  }
  const note = event as Note
  // Sort pitches low-to-high; VexFlow expects ascending order for chords.
  const keys = note.pitches.map(pitchToVexKey)
  const vn = new StaveNote({
    keys,
    duration: durationToVex(note.duration, note.dots),
    clef,
  })
  // Attach accidentals per key index, then dots. Always draw what the user explicitly entered —
  // even when redundant (key-implied or carried within the measure) — since musicians add those
  // for reading clarity. A plain note (no accidental) draws nothing and still carries in playback.
  note.pitches.forEach((pitch, idx) => {
    const vexAcc = accidentalToVex(pitch.accidental)
    if (vexAcc) vn.addModifier(new VexAccidental(vexAcc), idx)
  })
  if (note.dots > 0) Dot.buildAndAttach([vn], { all: true })
  addArticulations(vn, note)
  return vn
}

// Pin a manually-moved glyph to its notehead. offset.dx is the desired glyph-center X
// relative to the notehead anchor (getAbsoluteX), so the position is independent of
// VexFlow's accidental/dot column layout — adding notes/accidentals to the chord won't
// drag an already-moved glyph. offset.dy is a vertical offset from the auto line (which
// is itself stable, since a notehead's Y doesn't move when chord tones are added).
function pinGlyph(vn: StaveNote, mod: VexAccidental | Dot, noteheadX: number, idx: number, offset: GlyphOffset): void {
  const pos = mod.getPosition()
  const isLeft = pos === Modifier.Position.LEFT
  const width = mod.getWidth()
  const start = vn.getModifierStartXY(pos, idx)
  // Center X when our shift is zero: accidentals (LEFT) draw left of start, dots (RIGHT) right.
  const baseCenterX = isLeft ? start.x - width / 2 : start.x + width / 2
  const shift = (noteheadX + offset.dx) - baseCenterX
  // Modifier.setXShift negates for LEFT-positioned glyphs; getModifierStartXY hard-anchors
  // to getAbsoluteX, so this fully replaces the formatter's column shift.
  mod.setXShift(isLeft ? -shift : shift)
  mod.setYShift(mod.getYShift() + offset.dy)
}

// Apply stored per-pitch glyph offsets to a note's accidental/dot modifiers. Call after
// Formatter.format() and before voice.draw() so the pin rides on top of auto placement.
function applyGlyphOffsets(vn: StaveNote, note: Note): void {
  const noteheadX = vn.getAbsoluteX()
  for (const mod of vn.getModifiers()) {
    const idx = mod.getIndex()
    if (idx === undefined) continue
    const pitch = note.pitches[idx]
    if (!pitch) continue
    if (mod instanceof VexAccidental) {
      if (pitch.accidentalOffset) pinGlyph(vn, mod, noteheadX, idx, pitch.accidentalOffset)
    } else if (mod instanceof Dot) {
      if (pitch.dotOffset) pinGlyph(vn, mod, noteheadX, idx, pitch.dotOffset)
    }
  }
}

// Pin a manually-moved articulation. Articulations center on the notehead (no LEFT/RIGHT
// column), so offset.dx is the desired glyph-center X relative to the notehead anchor and
// offset.dy is an accumulated vertical nudge from the auto position — mirroring pinGlyph.
function pinArticulation(vn: StaveNote, mod: Articulation, noteheadX: number, offset: GlyphOffset): void {
  const start = vn.getModifierStartXY(mod.getPosition(), 0)
  mod.setXShift((noteheadX + offset.dx) - start.x)
  mod.setYShift(mod.getYShift() + offset.dy)
}

// The articulation modifiers on a note, in event.articulations order (add order = filter order).
function articulationModifiers(vn: StaveNote): Articulation[] {
  return vn.getModifiers().filter((m): m is Articulation => m instanceof Articulation)
}

// Apply stored articulation offsets. Call alongside applyGlyphOffsets (pre-draw). Works for
// notes and rests since articulations live on the event, not a pitch.
function applyArticulationOffsets(vn: StaveNote, event: NoteEvent): void {
  const arts = event.articulations
  if (!arts) return
  const noteheadX = vn.getAbsoluteX()
  const mods = articulationModifiers(vn)
  arts.forEach((art, i) => { if (art.offset && mods[i]) pinArticulation(vn, mods[i], noteheadX, art.offset) })
}

// Read the drawn center of each accidental/dot glyph for drag-handle placement. Call after
// voice.draw() so bounding boxes reflect the rendered (and nudged) positions.
function collectGlyphGeometry(vn: StaveNote, note: Note, out: GlyphGeometry[]): void {
  for (const mod of vn.getModifiers()) {
    const idx = mod.getIndex()
    if (idx === undefined || note.pitches[idx] === undefined) continue
    const kind = mod instanceof VexAccidental ? 'accidental' : mod instanceof Dot ? 'dot' : null
    if (!kind) continue
    const bb = mod.getBoundingBox()
    out.push({ noteId: note.id, pitchIndex: idx, kind, x: bb.getX() + bb.getW() / 2, y: bb.getY() + bb.getH() / 2, w: bb.getW(), h: bb.getH() })
  }
}

// Read the drawn center of each articulation glyph (notes and rests) for Sharpshooter/Broom
// handles. Keyed by articulation type rather than pitch index. Call after voice.draw().
function collectArticulationGeometry(vn: StaveNote, event: NoteEvent, out: GlyphGeometry[]): void {
  const arts = event.articulations
  if (!arts) return
  const mods = articulationModifiers(vn)
  arts.forEach((art, i) => {
    const mod = mods[i]
    if (!mod) return
    const bb = mod.getBoundingBox()
    out.push({ noteId: event.id, pitchIndex: -1, kind: 'articulation', artType: art.type, x: bb.getX() + bb.getW() / 2, y: bb.getY() + bb.getH() / 2, w: bb.getW(), h: bb.getH() })
  })
}

// Detect accidental glyphs that intrude into any notehead zone of the same chord.
// This catches dense stacked-seconds cases where VexFlow's column packing can still
// visually crowd or overlap displaced heads.
function collectIntraChordAccidentalConflicts(
  vn: StaveNote,
  note: Note,
  measureIndex: number,
  out: Array<{ noteId: string; measureIndex: number; pitchIndex: number; headIndex: number; overlapPx: number }>,
): void {
  const headXs = noteHeadXs(vn, vn.getAbsoluteX())
  const headYs = vn.getYs()
  for (const mod of vn.getModifiers()) {
    if (!(mod instanceof VexAccidental)) continue
    const pIdx = mod.getIndex()
    if (pIdx === undefined || note.pitches[pIdx] === undefined) continue
    const bb = mod.getBoundingBox()
    const accRight = bb.getX() + bb.getW()
    for (let i = 0; i < headXs.length; i++) {
      const hx = headXs[i]
      const hy = headYs[i]
      // Only compare against heads on nearby staff rows.
      if (Math.abs((bb.getY() + bb.getH() / 2) - hy) > 8) continue
      // Approximate notehead left edge from its center anchor.
      const headLeft = hx - 5
      const overlapPx = accRight - headLeft
      if (overlapPx > 0.5) {
        out.push({ noteId: note.id, measureIndex, pitchIndex: pIdx, headIndex: i, overlapPx: Number(overlapPx.toFixed(2)) })
      }
    }
  }
}

interface BuiltMeasure {
  realNotes: StaveNote[]          // every real note across voices, concatenated v1-then-v2
  events: NoteEvent[]             // source events, parallel 1:1 with realNotes
  onsets: Rational[]              // sounded onset (quarter-note beats from measure start), parallel to realNotes
  capacity: Rational              // measure capacity in quarter-note beats (the onset→x denominator)
  voices: Voice[]                 // one VexFlow Voice per occupied voice
  voiceRealNotes: StaveNote[][]   // real notes per voice, parallel to `voices` (for beams)
  voiceBeamGroups: StaveNote[][][] // per voice, beamable segments split at tuplet boundaries
  voiceNumbers: VoiceNumber[]     // voice number per entry in `voices`
  tuplets: Tuplet[]               // VexFlow tuplet objects to draw after formatting
}

const EMPTY_BUILT: BuiltMeasure = { realNotes: [], events: [], onsets: [], capacity: R_ZERO, voices: [], voiceRealNotes: [], voiceBeamGroups: [], voiceNumbers: [], tuplets: [] }

// Split one voice's real notes into contiguous beamable segments, breaking at every
// change of tuplet membership. Beams must not cross a tuplet boundary or join notes of
// different tuplet depth, so each tuplet group becomes its own segment and runs of
// plain notes form their own. With no tuplets this returns a single segment (identical
// to the previous whole-voice beaming).
function beamSegments(evs: NoteEvent[], vexNotes: StaveNote[], tuplets?: TupletDef[]): StaveNote[][] {
  const segments: StaveNote[][] = []
  let current: StaveNote[] = []
  let currentKey: string | undefined
  evs.forEach((ev, i) => {
    const t = tuplets?.find(tp => tp.memberIds.includes(ev.id))
    const key = t?.id // undefined = plain run
    if (key !== currentKey && current.length) {
      segments.push(current)
      current = []
    }
    currentKey = key
    current.push(vexNotes[i])
  })
  if (current.length) segments.push(current)
  return segments
}

// Construct VexFlow Tuplet objects for the tuplet groups whose members live in this voice.
// Members are gathered by event id in document order. In a multi-voice measure the bracket
// is placed away from the staff middle on the voice's stem side (voice 1 stems up → bracket
// above; voice 2 stems down → bracket below). Nested tuplets render stacked because VexFlow
// offsets each tuplet by NESTING_OFFSET when their note spans overlap.
function buildVexTuplets(
  evs: NoteEvent[],
  vexNotes: StaveNote[],
  tupletDefs: TupletDef[] | undefined,
  voice: VoiceNumber | undefined,
): Tuplet[] {
  if (!tupletDefs || tupletDefs.length === 0) return []
  const vexByEventId = new Map<string, StaveNote>()
  const evByEventId = new Map<string, NoteEvent>()
  evs.forEach((ev, i) => { vexByEventId.set(ev.id, vexNotes[i]); evByEventId.set(ev.id, ev) })
  const out: Tuplet[] = []
  for (const def of tupletDefs) {
    const notes = def.memberIds.map(id => vexByEventId.get(id)).filter((n): n is StaveNote => !!n)
    if (notes.length === 0) continue // members belong to a different voice
    // Print the number that matches the notes actually under the bracket, not the reserved
    // slot count: a 6:4 quarter tuplet filled with 3 half notes reads "3" (3:2), not "6".
    const members = def.memberIds.map(id => evByEventId.get(id)).filter((e): e is NoteEvent => !!e)
    const shown = displayTupletRatio(def, members)
    const location = voice === 2 ? Tuplet.LOCATION_BOTTOM : Tuplet.LOCATION_TOP
    out.push(
      new Tuplet(notes, {
        numNotes: shown.played,
        notesOccupied: shown.inSpaceOf,
        ratioed: false,   // engraving convention: print only the note count, never "6:4"/"5:3"
        bracketed: def.showBracket,
        location,
      }),
    )
  }
  return out
}

function buildMeasure(measure: Measure, timeSig: TimeSig, clef: Clef = 'treble'): BuiltMeasure {
  if (measure.notes.length === 0) return EMPTY_BUILT

  const voiceNumbers = occupiedVoices(measure)
  const multi = voiceNumbers.length > 1
  const realNotes: StaveNote[] = []
  const events: NoteEvent[] = []
  const onsets: Rational[] = []
  const voices: Voice[] = []
  const voiceRealNotes: StaveNote[][] = []
  const voiceBeamGroups: StaveNote[][][] = []
  const tuplets: Tuplet[] = []

  for (const v of voiceNumbers) {
    const evs = voiceEvents(measure, v)
    const vexNotes = evs.map(ev => buildVexNote(ev, clef))
    // With two voices on one staff, force voice 1 stems up / voice 2 stems down
    // (notation-engraving-spec §Stem Direction). A single voice keeps VexFlow auto.
    if (multi) vexNotes.forEach(vn => vn.setStemDirection(v === 1 ? Stem.UP : Stem.DOWN))
    const ghosts = buildGhostNotes(measureCapacity(timeSig) - measureBeatCount(measure, v))
    const voice = new Voice({ numBeats: timeSig.beats, beatValue: timeSig.beatType })
      .setStrict(false)
      .addTickables([...vexNotes, ...ghosts])
    voices.push(voice)
    voiceRealNotes.push(vexNotes)
    voiceBeamGroups.push(beamSegments(evs, vexNotes, measure.tuplets))
    realNotes.push(...vexNotes)
    events.push(...evs)
    // Sounded onset (tuplet-scaled) of each event within this voice, accumulated exactly. Rationals,
    // not floats: three triplet quarters must land on 0, 1/3, 2/3 and sum to exactly 1 so that the
    // same beat in a different part produces a byte-identical column key (see `key` in rational.ts).
    let acc = R_ZERO
    for (const ev of evs) {
      onsets.push(acc)
      acc = radd(acc, eventBeatsR(ev, measure.tuplets))
    }
    tuplets.push(...buildVexTuplets(evs, vexNotes, measure.tuplets, multi ? v : undefined))
  }
  return { realNotes, events, onsets, capacity: measureCapacityR(timeSig), voices, voiceRealNotes, voiceBeamGroups, voiceNumbers, tuplets }
}

/**
 * Pin every note of a measure to the SYSTEM-WIDE column at its sounded onset.
 *
 * This is what makes parts line up. A tick context's x is relative to the stave's note-start, and
 * the note-start is shared across the system (see `buildSystemLayout`), so
 * `getAbsoluteX() = tickContext.getX() + stave.getNoteStartX() + Stave.padding` is identical on
 * every staff for a given column. Same onset, same x — in every part, and in both staves of a grand
 * staff.
 *
 * VexFlow's own formatter cannot do this: it keys tick contexts by reduced-fraction numerator, which
 * collapses to incomparable scales once a tuplet meets a plain voice, and in any case only ever sees
 * the voices of one staff. So each voice is formatted in isolation first — that resolves accidental
 * columns, displaced noteheads, dots and stems — and then the x it chose is overwritten here.
 */
function applyColumnLayout(built: BuiltMeasure, table: MeasureColumns): void {
  const { realNotes, onsets } = built
  if (realNotes.length === 0 || table.columns.length === 0) return
  const index = columnIndex(table.columns)

  realNotes.forEach((vn, i) => {
    const at = index.get(rkey(onsets[i]))
    if (at === undefined) return   // onset absent from the table — leave the isolated format's x
    vn.getTickContext().setX(table.columns[at].dx)
  })
}

// Format every voice of a built measure, draw them, generate per-voice beams, apply glyph
// nudges, and collect geometry. Shared by single-staff and grand-staff rendering. Every measure
// takes the same route: each voice is formatted in isolation to resolve its accidentals and stems,
// then `applyColumnLayout` pins each note to the system's shared rhythmic column.
function formatDrawCollect(
  built: BuiltMeasure,
  stave: Stave,
  ctx: ReturnType<InstanceType<typeof Renderer>['getContext']>,
  idx: number,
  staveY: number,
  noteAreaWidth: number,
  table: MeasureColumns,
  out: {
    vexById: Map<string, StaveNote>
    noteGeometry: NoteGeometry[]
    glyphGeometry: GlyphGeometry[]
    intraChordConflicts: Array<{ noteId: string; measureIndex: number; pitchIndex: number; headIndex: number; overlapPx: number }>
  },
  previewIds?: Set<string>,
  notePad: number = NOTE_PAD,
  centerMeasureRests = false,
): void {
  const { voices, voiceBeamGroups, voiceNumbers, realNotes, events, tuplets } = built
  if (voices.length === 0) return
  const multi = voices.length > 1

  // Give every note its stave before formatting so VexFlow's accidental column layout
  // uses pixel-accurate line positions and clears displaced noteheads.
  voices.forEach(v => v.getTickables().forEach(t => t.setStave(stave)))
  const formatWidth = stave.getNoteEndX() - stave.getNoteStartX() - notePad
  const targetWidth = Math.max(noteAreaWidth, formatWidth)
  // ONE path for every measure — single-voice, multi-voice, treble and bass. Format each voice
  // alone so its accidentals, dots and stems resolve, then let the system's shared column table
  // decide x. Keeping VexFlow's native x for single-voice measures is precisely what used to make
  // a one-voice staff disagree with a two-voice staff playing the same rhythm.
  voices.forEach(v => new Formatter().joinVoices([v]).format([v], targetWidth))
  applyColumnLayout(built, table)
  // A bar holding nothing but one rest is a measure rest: engravers centre it in the bar.
  if (centerMeasureRests && voices.length === 1 && events.length === 1 && events[0].type === 'rest') {
    const vn = realNotes[0]
    const w = vn.getWidth()
    vn.getTickContext().setX(Math.max(0, (noteAreaWidth - w) / 2))
  }

  // Beam per segment so beams never cross a tuplet boundary (segments are split there).
  const beams = voiceBeamGroups.flatMap((segments, vi) =>
    segments.flatMap(seg =>
      Beam.generateBeams(seg, multi ? { stemDirection: voiceNumbers[vi] === 1 ? Stem.UP : Stem.DOWN } : undefined),
    ),
  )
  // Apply manual accidental/dot/articulation nudges on top of auto layout before drawing.
  events.forEach((ev, k) => {
    if (ev.type === 'note') applyGlyphOffsets(realNotes[k], ev)
    applyArticulationOffsets(realNotes[k], ev)
  })
  // Optimistic AI preview: paint staged (not-yet-accepted) events violet. Style is applied to the
  // StaveNote (notehead/stem/flag/accidentals/dots) and to any beam whose every member is staged.
  const previewVexNotes = new Set<StaveNote>()
  if (previewIds && previewIds.size) {
    events.forEach((ev, k) => {
      if (!previewIds.has(ev.id)) return
      const vn = realNotes[k]
      vn.setStyle(PREVIEW_STYLE)
      previewVexNotes.add(vn)
    })
  }
  voices.forEach(v => v.draw(ctx, stave))
  beams.forEach(b => {
    const bn = b.getNotes()
    if (previewVexNotes.size && bn.length && bn.every(n => previewVexNotes.has(n as StaveNote))) b.setStyle(PREVIEW_STYLE)
    b.setContext(ctx).draw()
  })
  // Tuplet brackets/numbers ride on top of the formatted notes and beams.
  tuplets.forEach(t => t.setContext(ctx).draw())

  events.forEach((ev, k) => {
    const vn = realNotes[k]
    out.vexById.set(ev.id, vn)
    const ys = vn.getYs()
    const ax = vn.getAbsoluteX()
    const ext = noteExtents(vn)
    // Stem extent (topY/baseY are unordered by stem direction); normalise to top/bottom for placement.
    const stemExt = ev.type === 'note' ? vn.getStemExtents() : null
    const stemTopY = stemExt ? Math.min(stemExt.topY, stemExt.baseY) : (ys[0] ?? staveY)
    const stemBottomY = stemExt ? Math.max(stemExt.topY, stemExt.baseY) : (ys[ys.length - 1] ?? staveY)
    out.noteGeometry.push({
      id: ev.id,
      type: ev.type,
      voice: ev.voice,
      x: ax,
      cx: ev.type === 'rest' ? glyphCenterX(vn) : noteheadCenterX(vn),
      leftX: ax - ext.accLeft,
      rightX: ax + ext.rightExt,
      y: ys[0] ?? staveY,
      ys: ys.length ? [...ys] : [staveY],
      xs: noteHeadXs(vn, ax),
      stemTopY,
      stemBottomY,
      measureIndex: idx,
      onset: built.onsets[k] ? toFloat(built.onsets[k]) : undefined,
      headCx: ev.type === 'note' ? noteHeadXs(vn, ax)[0] + vn.getGlyphWidth() / 2 : undefined,
    })
    if (ev.type === 'note') {
      collectGlyphGeometry(vn, ev, out.glyphGeometry)
      collectIntraChordAccidentalConflicts(vn, ev, idx, out.intraChordConflicts)
    }
    collectArticulationGeometry(vn, ev, out.glyphGeometry)
  })
}

function effectiveKeySigAt(measures: Measure[], idx: number, global: KeySig): KeySig {
  for (let i = idx; i >= 0; i--) {
    if (measures[i].keySig) return measures[i].keySig!
  }
  return global
}

export interface MeasureGeometry {
  x: number
  width: number
  noteStartX: number   // x where notes begin (after clef/key/time sig) — for measure-start mark placement
}

export interface NoteGeometry {
  id: string
  type: 'note' | 'rest'
  voice: VoiceNumber   // which voice this event belongs to (for placement disambiguation)
  x: number            // notehead anchor x in SVG px
  cx: number           // glyph visual center x in SVG px (for centering rest overlays)
  leftX: number        // true left edge incl. accidentals/displaced heads (for cursor zone)
  rightX: number       // true right edge incl. dots/displaced heads
  y: number            // notehead y in SVG px (primary/lowest pitch for chords)
  ys: number[]         // every notehead y (all pitches of a chord) for hit testing
  xs: number[]         // every notehead x (incl. displaced 2nds), aligned 1:1 with ys
  stemTopY: number     // top of the stem (above the heads for a stem-up note) — for mark placement
  stemBottomY: number  // bottom of the stem
  measureIndex: number
  onset?: number       // quarter-beats from the measure start (rhythmic column of this event)
  headCx?: number      // visual centre x of the (first) notehead glyph — what marks line up with
}

export interface TempoMarkGeometry {
  x: number
  y: number
  tempo: number
  measureNumber: number
}

// Drawn position of a note's accidental or dot glyph, used to place drag handles
// when adjusting it. Center point in SVG px (same space as NoteGeometry).
export interface GlyphGeometry {
  noteId: string
  pitchIndex: number          // pitch the accidental/dot belongs to; -1 for articulations
  kind: 'accidental' | 'dot' | 'articulation'
  artType?: ArticulationType  // set when kind === 'articulation'
  x: number
  y: number
  w?: number
  h?: number
}

// Drawn shape of a slur/tie, used to place drag handles when editing.
export interface TieGeometry {
  id: string
  startX: number
  startY: number
  endX: number
  endY: number
  cp1: number
  direction: number   // 1 = bulge down, -1 = bulge up
}

// A removable key-sig or time-sig decoration in a non-first measure.
export interface DecorGeometry {
  kind: 'keySig' | 'timeSig'
  measureIndex: number
  measureId: string
  x: number   // approximate glyph center x
  y: number   // approximate glyph center y (staff midline)
}

export interface StaffLayout {
  width: number
  height: number
  measures: MeasureGeometry[]
  notes: NoteGeometry[]
  glyphs: GlyphGeometry[]
  tempoMarks: TempoMarkGeometry[]
  ties: TieGeometry[]
  decorations: DecorGeometry[]
}

export interface RenderScoreOptions {
  container: HTMLElement
  measures: Measure[]
  timeSig: TimeSig
  keySig: KeySig
  clef?: Clef
  ties?: Tie[]
  staveY?: number
  initialTempo?: number
  tempoChanges?: { measureNumber: number; tempo: number }[]
  // Pre-computed stave widths (used for synchronized grand staff columns).
  /** System-wide layout shared by every staff. Omit for isolated scratch renders. */
  systemLayout?: SystemLayout
  // Event/tie ids the AI proposed this turn (staged): drawn violet as an optimistic preview.
  previewIds?: Set<string>
  /** Page mode: the whole part's events (display space), so ties crossing this system's edge are
   *  drawn as half-curves instead of vanishing. See DrawStaffOptions.partialTiesFrom. */
  partialTiesFrom?: NoteEvent[]
}

export function renderStaff({
  container,
  measures,
  timeSig,
  keySig,
  clef = 'treble',
  ties = [],
  staveY = 48,
  initialTempo,
  tempoChanges = [],
  systemLayout,
  previewIds,
  partialTiesFrom,
}: RenderScoreOptions): StaffLayout {
  container.innerHTML = ''
  const renderer = new Renderer(container as HTMLDivElement, Renderer.Backends.SVG)
  const ctx = renderer.getContext()

  // When no system is supplied (the scratch renders: ghost note, insert staff, smoke test) this
  // staff IS the system — a degenerate one-staff case of exactly the same computation, so there is
  // only ever one code path.
  const sys = systemLayout ?? buildSystemLayout([{ measures, keySig, timeSig, clef }])
  const staveWidths = sys.staveWidths.slice(0, measures.length)
  const totalWidth = LEFT_MARGIN + staveWidths.reduce((a, b) => a + b, 0) + RIGHT_MARGIN
  renderer.resize(totalWidth, STAFF_HEIGHT)

  const drawn = drawStaffInto(ctx, {
    measures, timeSig, keySig, clef, ties, staveY, x0: LEFT_MARGIN, sys,
    initialTempo, tempoChanges, previewIds, ledgerGuides: true, partialTiesFrom,
  })

  return {
    width: totalWidth,
    height: STAFF_HEIGHT,
    measures: drawn.measures,
    notes: drawn.notes,
    glyphs: drawn.glyphs,
    tempoMarks: drawn.tempoMarks,
    ties: drawn.ties,
    decorations: drawn.decorations,
  }
}

type VexContext = ReturnType<InstanceType<typeof Renderer>['getContext']>

export interface DrawStaffOptions {
  measures: Measure[]
  timeSig: TimeSig
  keySig: KeySig
  clef: Clef
  ties?: Tie[]
  /** Stave top y (VexFlow's stave y, above the space it reserves over the top line). */
  staveY: number
  /** x of the first measure's left edge. */
  x0: number
  /** The system this staff belongs to; widths and columns are shared with every other staff. */
  sys: SystemLayout
  initialTempo?: number
  tempoChanges?: { measureNumber: number; tempo: number }[]
  previewIds?: Set<string>
  /** The editor's faint aiming lines above/below the staff. Never on paper. */
  ledgerGuides: boolean
  /**
   * Measures whose signatures this staff follows. A grand staff's bass deliberately takes the
   * treble's signatures (see renderGrandStaff); default is the staff's own measures.
   */
  sigMeasures?: Measure[]
  /** Close the last measure with a final (thin-thick) barline — the end of a printed score. */
  finalBarline?: boolean
  /** See `StaffSpec.carriedTimeSig`; must match what the system layout was built from. */
  carriedTimeSig?: TimeSig
  /** See `StaffSpec.courtesy`; must match what the system layout was built from. */
  courtesy?: CourtesySpec
  /** Centre a measure's lone full-measure rest in the bar (engraving convention). Print only. */
  centerMeasureRests?: boolean
  /**
   * Every event of this staff's whole part, in document order. When given, ties and slurs whose
   * other end lies on another system are drawn as half-curves to/from the system edge instead of
   * being dropped. Print only (the editor shows one continuous system).
   */
  partialTiesFrom?: NoteEvent[]
}

export interface DrawnStaff {
  measures: MeasureGeometry[]
  notes: NoteGeometry[]
  glyphs: GlyphGeometry[]
  tempoMarks: TempoMarkGeometry[]
  ties: TieGeometry[]
  decorations: DecorGeometry[]
  /** The drawn VexFlow staves, one per measure — for connectors that span several staves. */
  staves: Stave[]
}

/**
 * Draw one staff of a system into an existing context: staves, signatures, notes, beams, tuplets and
 * ties, collecting the geometry the editor's overlays and the print engraver's placement need.
 *
 * This is the shared drawing core. The editor reaches it through `renderStaff` (one staff per SVG,
 * with ledger guides); the print engraver calls it once per staff to stack a whole system into one
 * SVG. Glyphs are identical either way — only the caller's sizing and chrome differ.
 */
export function drawStaffInto(ctx: VexContext, o: DrawStaffOptions): DrawnStaff {
  const { measures, timeSig, keySig, clef, ties = [], staveY, sys, initialTempo, tempoChanges = [], previewIds } = o
  const sigMeasures = o.sigMeasures ?? measures

  // Compute effective per-measure sigs (walk-backwards propagation).
  const effTimeSigs = measures.map((_, i) => effectiveTimeSigAt(sigMeasures, i, timeSig))
  const effKeySigs  = measures.map((_, i) => effectiveKeySigAt(sigMeasures, i, keySig))

  // Pass 1 — build voices against the system-wide layout.
  const built = measures.map((m, i) => buildMeasure(m, effTimeSigs[i], clef))
  const staveWidths: number[] = sys.staveWidths.slice(0, measures.length)
  const noteStartOffsets = sys.noteStartOffsets
  const decorSpecs = decorSpecsFor(effKeySigs, effTimeSigs, clef, o.carriedTimeSig)

  // Pass 2 — layout and draw.
  const geometry: MeasureGeometry[] = []
  const noteGeometry: NoteGeometry[] = []
  const glyphGeometry: GlyphGeometry[] = []
  const intraChordConflicts: Array<{ noteId: string; measureIndex: number; pitchIndex: number; headIndex: number; overlapPx: number }> = []
  const tempoMarkGeometry: TempoMarkGeometry[] = []
  const decorGeometry: DecorGeometry[] = []
  const vexById = new Map<string, StaveNote>()
  const staves: Stave[] = []
  let x = o.x0

  measures.forEach((measure, idx) => {
    const staveWidth = staveWidths[idx]
    const stave = new Stave(x, staveY, staveWidth, STAVE_OPTIONS)

    // Decorations come from the shared spec so they match the headless probe that measured
    // `noteStartOffsets` exactly. Preview marking and glyph geometry stay here — they need the
    // measure id and the stave's absolute x.
    const spec = decorSpecs[idx]
    applyStaveDecor(stave, spec, kind => {
      if (kind === 'keySig') {
        markStavePreview(stave, previewIds?.has(`keysig:${measure.id}`))
        // Clef is ~40px wide; key sig center is roughly halfway through the key sig area.
        decorGeometry.push({
          kind: 'keySig',
          measureIndex: idx,
          measureId: measure.id,
          x: idx === 0 ? x + 65 : x + KEY_CHANGE_ALLOWANCE / 2,
          y: staveY + 24,
        })
      } else if (kind === 'timeSig') {
        markStavePreview(stave, previewIds?.has(`timesig:${measure.id}`))
        if (idx > 0) {
          const keyOffset = spec.keySig ? KEY_CHANGE_ALLOWANCE : 0
          decorGeometry.push({ kind: 'timeSig', measureIndex: idx, measureId: measure.id, x: x + keyOffset + TIME_CHANGE_ALLOWANCE / 2, y: staveY + 24 })
        }
      }
    })

    // Cause A: every staff in the system shares one note-start, so the note area begins at the same
    // x on all of them even when their key signatures differ in width (transposing instruments).
    // Must come after all modifiers — `setNoteStartX` overrides what `format()` computed — and
    // before `draw()`, which only re-formats when the stave has not been formatted yet.
    stave.setNoteStartX(x + noteStartOffsets[idx])
    if (o.finalBarline && idx === measures.length - 1) stave.setEndBarType(Barline.type.END)
    if (o.courtesy && idx === measures.length - 1) applyCourtesy(stave, o.courtesy)

    stave.setContext(ctx).draw()
    if (o.ledgerGuides) drawLedgerGuides(ctx, stave)
    staves.push(stave)

    // Tempo marking above the stave.
    const tempoAtMeasure = getTempoAtMeasure(measure.number, initialTempo, tempoChanges)
    // The opening tempo belongs to the score's first bar, not to every system's first bar — and
    // under pagination `idx` is system-local, so `measure.number` is the only reliable test.
    const showTempo =
      (measure.number === 1 && initialTempo !== undefined) ||
      tempoChanges.some(tc => tc.measureNumber === measure.number)
    if (showTempo && tempoAtMeasure !== undefined) {
      tempoMarkGeometry.push({ x, y: staveY, tempo: tempoAtMeasure, measureNumber: measure.number })
    }

    formatDrawCollect(built[idx], stave, ctx, idx, staveY, sys.usableWidths[idx], sys.columns[idx], {
      vexById, noteGeometry, glyphGeometry, intraChordConflicts,
    }, previewIds, sys.notePad, o.centerMeasureRests)

    geometry.push({ x, width: staveWidth, noteStartX: stave.getNoteStartX() })
    x += staveWidth
  })

  // Pass 3 — draw ties/slurs.
  const tieGeometry = drawTies(ties, measures, vexById, ctx, previewIds)
  if (o.partialTiesFrom) tieGeometry.push(...drawPartialTies(ties, measures, vexById, ctx, o.partialTiesFrom))

  return {
    measures: geometry,
    notes: noteGeometry,
    glyphs: glyphGeometry,
    tempoMarks: tempoMarkGeometry,
    ties: tieGeometry,
    decorations: decorGeometry,
    staves,
  }
}

function getTempoAtMeasure(
  measureNumber: number,
  initialTempo: number | undefined,
  tempoChanges: { measureNumber: number; tempo: number }[],
): number | undefined {
  let result = initialTempo
  for (const tc of tempoChanges) {
    if (tc.measureNumber <= measureNumber) result = tc.tempo
    else break
  }
  return result
}

// ──────────────────────────────────────────────────────────────────────────────
// Grand Staff rendering (piano: treble + bass linked, with brace)
// ──────────────────────────────────────────────────────────────────────────────

export const GRAND_TREBLE_Y = 36
export const GRAND_BASS_Y = 284   // gap between staves ~192px
// Guides each grand stave may draw into the shared inner gap: up to (not past) its midpoint.
const GRAND_INNER_GUIDES = Math.min(LEDGER_REACH, Math.floor((GRAND_BASS_Y - GRAND_TREBLE_Y - 4 * LINE_SPACING) / 2 / LINE_SPACING))
export const GRAND_STAFF_HEIGHT = 456

export interface GrandStaffLayout {
  width: number
  height: number
  measures: MeasureGeometry[]
  trebleNotes: NoteGeometry[]
  bassNotes: NoteGeometry[]
  trebleGlyphs: GlyphGeometry[]
  bassGlyphs: GlyphGeometry[]
  tempoMarks: TempoMarkGeometry[]
  trebleTies: TieGeometry[]
  bassTies: TieGeometry[]
  decorations: DecorGeometry[]
}

export interface RenderGrandStaffOptions {
  container: HTMLElement
  trebleMeasures: Measure[]
  bassMeasures: Measure[]
  timeSig: TimeSig
  keySig: KeySig
  trebleTies?: Tie[]
  bassTies?: Tie[]
  initialTempo?: number
  tempoChanges?: { measureNumber: number; tempo: number }[]
  // Pre-computed stave widths for system-wide alignment across all parts.
  /** System-wide layout shared by every staff. Omit for isolated scratch renders. */
  systemLayout?: SystemLayout
  // Event/tie ids the AI proposed this turn (staged): drawn violet as an optimistic preview.
  previewIds?: Set<string>
  /** Page mode: each staff's whole-part events, for half-ties at the system edges. */
  partialTiesFrom?: { treble: NoteEvent[]; bass: NoteEvent[] }
}

export function renderGrandStaff({
  container,
  trebleMeasures,
  bassMeasures,
  timeSig,
  keySig,
  trebleTies = [],
  bassTies = [],
  initialTempo,
  tempoChanges = [],
  systemLayout,
  previewIds,
  partialTiesFrom,
}: RenderGrandStaffOptions): GrandStaffLayout {
  container.innerHTML = ''
  const renderer = new Renderer(container as HTMLDivElement, Renderer.Backends.SVG)
  const ctx = renderer.getContext()

  const count = Math.max(trebleMeasures.length, bassMeasures.length)

  // Effective sigs for each measure across both staves (treble drives, since they're linked).
  const effTimeSigs = trebleMeasures.map((_, i) => effectiveTimeSigAt(trebleMeasures, i, timeSig))
  const effKeySigs  = trebleMeasures.map((_, i) => effectiveKeySigAt(trebleMeasures, i, keySig))

  // Build voices for both staves.
  const trebleBuilt = trebleMeasures.map((m, i) => buildMeasure(m, effTimeSigs[i], 'treble'))
  const bassBuilt   = bassMeasures.map((m, i) => buildMeasure(m, effTimeSigs[i] ?? timeSig, 'bass'))

  // Compute per-measure note-area widths — take max of treble and bass so columns align.
  // Treble and bass are two staves of ONE system: they share widths, one note-start and (once the
  // column engine lands) one rhythmic grid. The piano's two staves are notationally linked, so both
  // specs deliberately take the TREBLE's effective signatures — a bass measure-local sig override is
  // ignored by design, not by oversight.
  const sys = systemLayout ?? buildSystemLayout([
    { measures: trebleMeasures, keySig, timeSig, clef: 'treble', isGrand: true },
    { measures: bassMeasures, keySig, timeSig, clef: 'bass', isGrand: true },
  ])
  const staveWidths = sys.staveWidths.slice(0, count)
  const noteStartOffsets = sys.noteStartOffsets
  const trebleDecorSpecs = decorSpecsFor(effKeySigs, effTimeSigs, 'treble')

  const totalWidth  = LEFT_MARGIN + staveWidths.reduce((a, b) => a + b, 0) + RIGHT_MARGIN
  renderer.resize(totalWidth, GRAND_STAFF_HEIGHT)

  const measureGeometry: MeasureGeometry[] = []
  const tempoMarkGeometry: TempoMarkGeometry[] = []
  const decorGeometry: DecorGeometry[] = []
  const trebleNoteGeometry: NoteGeometry[] = []
  const bassNoteGeometry: NoteGeometry[] = []
  const trebleGlyphGeometry: GlyphGeometry[] = []
  const bassGlyphGeometry: GlyphGeometry[] = []
  const trebleIntraChordConflicts: Array<{ noteId: string; measureIndex: number; pitchIndex: number; headIndex: number; overlapPx: number }> = []
  const bassIntraChordConflicts: Array<{ noteId: string; measureIndex: number; pitchIndex: number; headIndex: number; overlapPx: number }> = []
  const trebleVexById = new Map<string, StaveNote>()
  const bassVexById   = new Map<string, StaveNote>()

  let x = LEFT_MARGIN

  for (let idx = 0; idx < count; idx++) {
    const staveWidth = staveWidths[idx]

    // Treble stave
    const trebleStave = new Stave(x, GRAND_TREBLE_Y, staveWidth, STAVE_OPTIONS)
    // Bass stave
    const bassStave   = new Stave(x, GRAND_BASS_Y, staveWidth, STAVE_OPTIONS)

    // One spec drives both staves, and the same spec measured `noteStartOffsets` — so treble and
    // bass are guaranteed to share a note-start rather than merely happening to.
    const trebleId = trebleMeasures[idx]?.id
    const bassId = bassMeasures[idx]?.id
    const spec = trebleDecorSpecs[idx]
    applyStaveDecor(trebleStave, { ...spec, clef: spec.clef ? 'treble' : undefined }, kind => {
      if (kind === 'keySig') {
        markStavePreview(trebleStave, previewIds?.has(`keysig:${trebleId}`))
        if (trebleId) decorGeometry.push({
          kind: 'keySig',
          measureIndex: idx,
          measureId: trebleId,
          x: idx === 0 ? x + 75 : x + KEY_CHANGE_ALLOWANCE / 2,
          y: GRAND_TREBLE_Y + 24,
        })
      } else if (kind === 'timeSig') {
        markStavePreview(trebleStave, previewIds?.has(`timesig:${trebleId}`))
        if (idx > 0 && trebleId) {
          const keyOffset = spec.keySig ? KEY_CHANGE_ALLOWANCE : 0
          decorGeometry.push({ kind: 'timeSig', measureIndex: idx, measureId: trebleId, x: x + keyOffset + TIME_CHANGE_ALLOWANCE / 2, y: GRAND_TREBLE_Y + 24 })
        }
      }
    })
    applyStaveDecor(bassStave, { ...spec, clef: spec.clef ? 'bass' : undefined }, kind => {
      if (kind === 'keySig') markStavePreview(bassStave, previewIds?.has(`keysig:${bassId}`))
      else if (kind === 'timeSig') markStavePreview(bassStave, previewIds?.has(`timesig:${bassId}`))
    })

    trebleStave.setNoteStartX(x + noteStartOffsets[idx])
    bassStave.setNoteStartX(x + noteStartOffsets[idx])

    trebleStave.setContext(ctx).draw()
    bassStave.setContext(ctx).draw()
    drawLedgerGuides(ctx, trebleStave, { maxBelow: GRAND_INNER_GUIDES })
    drawLedgerGuides(ctx, bassStave, { maxAbove: GRAND_INNER_GUIDES, key: 1 })

    // Brace + barline connector on first measure.
    if (idx === 0) {
      const brace = new StaveConnector(trebleStave, bassStave)
      brace.setType(StaveConnector.type.BRACE)
      brace.setContext(ctx).draw()

      const leftBar = new StaveConnector(trebleStave, bassStave)
      leftBar.setType(StaveConnector.type.SINGLE_LEFT)
      leftBar.setContext(ctx).draw()
    }

    // Tempo marking
    const trebleMeasure = trebleMeasures[idx]
    if (trebleMeasure) {
      // Keyed off the measure NUMBER, not the index: under pagination `idx` is system-local, and
      // the opening tempo belongs to the score's first bar, not to every page's first bar.
      const showTempo =
        (trebleMeasure.number === 1 && initialTempo !== undefined) ||
        tempoChanges.some(tc => tc.measureNumber === trebleMeasure.number)
      if (showTempo) {
        const tempo = getTempoAtMeasure(trebleMeasure.number, initialTempo, tempoChanges)
        if (tempo !== undefined) {
          tempoMarkGeometry.push({ x, y: GRAND_TREBLE_Y, tempo, measureNumber: trebleMeasure.number })
        }
      }
    }

    // Draw treble notes
    if (trebleBuilt[idx]) {
      formatDrawCollect(trebleBuilt[idx], trebleStave, ctx, idx, GRAND_TREBLE_Y, sys.usableWidths[idx], sys.columns[idx], {
        vexById: trebleVexById, noteGeometry: trebleNoteGeometry, glyphGeometry: trebleGlyphGeometry, intraChordConflicts: trebleIntraChordConflicts,
      }, previewIds)
    }

    // Draw bass notes
    if (bassBuilt[idx]) {
      formatDrawCollect(bassBuilt[idx], bassStave, ctx, idx, GRAND_BASS_Y, sys.usableWidths[idx], sys.columns[idx], {
        vexById: bassVexById, noteGeometry: bassNoteGeometry, glyphGeometry: bassGlyphGeometry, intraChordConflicts: bassIntraChordConflicts,
      }, previewIds)
    }

    measureGeometry.push({ x, width: staveWidth, noteStartX: trebleStave.getNoteStartX() })
    x += staveWidth
  }

  // Draw ties for both staves
  const trebleTieGeometry = drawTies(trebleTies, trebleMeasures, trebleVexById, ctx, previewIds)
  const bassTieGeometry   = drawTies(bassTies, bassMeasures, bassVexById, ctx, previewIds)
  if (partialTiesFrom) {
    trebleTieGeometry.push(...drawPartialTies(trebleTies, trebleMeasures, trebleVexById, ctx, partialTiesFrom.treble))
    bassTieGeometry.push(...drawPartialTies(bassTies, bassMeasures, bassVexById, ctx, partialTiesFrom.bass))
  }

  return {
    width: totalWidth,
    height: GRAND_STAFF_HEIGHT,
    measures: measureGeometry,
    trebleNotes: trebleNoteGeometry,
    bassNotes: bassNoteGeometry,
    trebleGlyphs: trebleGlyphGeometry,
    bassGlyphs: bassGlyphGeometry,
    tempoMarks: tempoMarkGeometry,
    trebleTies: trebleTieGeometry,
    bassTies: bassTieGeometry,
    decorations: decorGeometry,
  }
}

/**
 * Ties and slurs with exactly ONE end on this system: drawn from the note to the system's end, or
 * from the system's start to the note, the way engravers split a curve at a line break. Tie vs.
 * slur and the endpoint heads are resolved against the whole part (`allEvents`), since the other
 * end is not drawn here. Ties entirely on this system are `drawTies`' job; ties with neither end
 * here are skipped.
 */
function drawPartialTies(
  ties: Tie[],
  measures: Measure[],
  vexById: Map<string, StaveNote>,
  ctx: ReturnType<InstanceType<typeof Renderer>['getContext']>,
  allEvents: NoteEvent[],
): TieGeometry[] {
  const out: TieGeometry[] = []
  const order = new Map(allEvents.map((ev, i) => [ev.id, i]))
  const byId = new Map(allEvents.map(ev => [ev.id, ev]))
  const local = measures.flatMap(m => m.notes)

  for (const tie of ties) {
    const first = vexById.get(tie.from.note)
    const last = vexById.get(tie.to.note)
    if (!!first === !!last) continue
    const fromEv = byId.get(tie.from.note)
    const toEv = byId.get(tie.to.note)
    if (fromEv?.type !== 'note' || toEv?.type !== 'note') continue
    const fromIdx = fromEv.pitches.findIndex(p => p.id === tie.from.pitch)
    const toIdx = toEv.pitches.findIndex(p => p.id === tie.to.pitch)
    if (fromIdx < 0 || toIdx < 0) continue

    try {
      // Tie vs. slur exactly as `drawTies` decides it, but over the whole part.
      const lo = order.get(fromEv.id) ?? 0
      const hi = order.get(toEv.id) ?? 0
      let interior = 0
      for (let k = lo + 1; k < hi; k++) {
        const ev = allEvents[k]
        if (ev.voice === fromEv.voice && ev.type === 'note') interior++
      }
      const isTie = fromEv.voice === toEv.voice && interior === 0 && samePitch(fromEv.pitches[fromIdx], toEv.pitches[toIdx])

      const present = (first ?? last)!
      const idx = first ? fromIdx : toIdx
      const staveTie = new StaveTie({
        firstNote: first ?? null,
        lastNote: last ?? null,
        firstIndexes: [idx],
        lastIndexes: [idx],
      })
      // The half-curve's domain: the present note, plus (for a slur) the rest of its phrase on
      // this system, in the direction of the break.
      const covered: StaveNote[] = []
      const presentEv = first ? fromEv : toEv
      const at = local.findIndex(ev => ev.id === presentEv.id)
      const span = first ? local.slice(at) : local.slice(0, at + 1)
      for (const ev of isTie ? [presentEv] : span) {
        if (ev.voice !== presentEv.voice) continue
        const vn = vexById.get(ev.id)
        if (vn) covered.push(vn)
      }
      const ys = present.getYs()
      const firstX = staveTie.getFirstX()
      const lastX = staveTie.getLastX()
      const { direction, cp1, cp2 } = computeCurvePlacement({
        isTie, fromIdx: idx, toIdx: idx,
        firstYs: ys, lastYs: ys,
        firstX, lastX,
        pixelSpan: Math.abs(lastX - firstX),
        coveredNotes: covered.length ? covered : [present],
        middleLineY: present.getStave()?.getYForLine(2) ?? ys[idx] ?? 0,
        voiceSide: null,
        // Only the side survives a split; endpoint nudges belonged to the whole curve.
        override: tie.curve?.direction ? { direction: tie.curve.direction } : undefined,
      })
      staveTie.setDirection(direction)
      staveTie.renderOptions.cp1 = cp1
      staveTie.renderOptions.cp2 = cp2
      if (last) {
        const endAcc = noteExtents(last).accLeft
        if (endAcc > 2) staveTie.renderOptions.lastXShift = -endAcc
      }
      staveTie.setContext(ctx).draw()
      out.push({ id: tie.id, startX: firstX, startY: ys[idx] ?? 0, endX: lastX, endY: ys[idx] ?? 0, cp1, direction })
    } catch (err) {
      console.error('Failed to draw partial tie', tie, err)
    }
  }
  return out
}

function drawTies(
  ties: Tie[],
  measures: Measure[],
  vexById: Map<string, StaveNote>,
  ctx: ReturnType<InstanceType<typeof Renderer>['getContext']>,
  previewIds?: Set<string>,
): TieGeometry[] {
  const out: TieGeometry[] = []
  const flatEventIds = measures.flatMap(m => m.notes.map(ev => ev.id))
  const eventIdToIdx = new Map(flatEventIds.map((id, i) => [id, i] as [string, number]))
  const noteByIdFlat = new Map<string, Note>()
  const voiceByIdFlat = new Map<string, VoiceNumber>()
  for (const m of measures) {
    for (const ev of m.notes) {
      voiceByIdFlat.set(ev.id, ev.voice)
      if (ev.type === 'note') noteByIdFlat.set(ev.id, ev)
    }
  }

  for (const tie of ties) {
    const first = vexById.get(tie.from.note)
    const last  = vexById.get(tie.to.note)
    if (!first || !last) continue
    try {
      const ov       = tie.curve
      const fromNote = noteByIdFlat.get(tie.from.note)
      const toNote   = noteByIdFlat.get(tie.to.note)
      // Resolve each endpoint to a single notehead index via its stable Pitch.id. Pitches
      // map to StaveNote keys in pitch-array order (see buildVexNote), so the array index
      // IS the notehead index. Skip the tie if either head no longer exists (e.g. deleted).
      const fromIdx = fromNote?.pitches.findIndex(p => p.id === tie.from.pitch) ?? -1
      const toIdx   = toNote?.pitches.findIndex(p => p.id === tie.to.pitch)   ?? -1
      if (fromIdx < 0 || toIdx < 0) continue
      const firstIndexes = [fromIdx]
      const lastIndexes  = [toIdx]

      const iFrom    = eventIdToIdx.get(tie.from.note) ?? -1
      const iTo      = eventIdToIdx.get(tie.to.note)   ?? -1
      const lo = Math.min(iFrom, iTo)
      const hi = Math.max(iFrom, iTo)

      const fromVoice = voiceByIdFlat.get(tie.from.note)
      const sameVoice = fromVoice !== undefined && fromVoice === voiceByIdFlat.get(tie.to.note)

      // Tie vs. slur. A tie sustains one pitch with *nothing* in between — same endpoint
      // pitch AND no intervening note of the same voice. The moment a different note sits
      // between two same-pitch heads, it's a phrase (legato) slur, not a sustain, so it
      // must arc over/under that note and be spaced as a slur. Different endpoint pitches
      // are always a slur.
      let interiorNoteCount = 0
      if (sameVoice) {
        for (let k = lo + 1; k < hi; k++) {
          const id = flatEventIds[k]
          if (voiceByIdFlat.get(id) === fromVoice && noteByIdFlat.has(id)) interiorNoteCount++
        }
      }
      const endpointsSamePitch = !!fromNote && !!toNote && samePitch(fromNote.pitches[fromIdx], toNote.pitches[toIdx])
      const isTie = endpointsSamePitch && interiorNoteCount === 0

      const staveTie  = new StaveTie({ firstNote: first, lastNote: last, firstIndexes, lastIndexes })

      // Per-notehead endpoint Ys. flattenedEndpointYs returns the full notehead arrays for
      // ties (untouched) and a flattened index-0 for slurs. StaveTie.renderTie indexes these
      // by firstIndexes/lastIndexes, so each tied pitch arches from its own notehead.
      const { firstYs: baseFirstYs, lastYs: baseLastYs } = flattenedEndpointYs(first, last, !!isTie, fromIdx, toIdx)
      const flatFirstYs = [...baseFirstYs]
      const flatLastYs  = [...baseLastYs]
      // Manual vertical shift nudges every tied notehead uniformly.
      if (ov?.startDY) for (const i of firstIndexes) flatFirstYs[i] = (flatFirstYs[i] ?? 0) + ov.startDY
      if (ov?.endDY)   for (const i of lastIndexes)  flatLastYs[i]  = (flatLastYs[i]  ?? 0) + ov.endDY
      staveTie.getFirstYs = () => flatFirstYs
      staveTie.getLastYs  = () => flatLastYs

      // Auto-placement: side (above/below) + arch height. Manual overrides on tie.curve
      // win inside computeCurvePlacement. See curvePlacement.ts for the decision flow.
      const firstX  = first.getAbsoluteX()
      const lastX   = last.getAbsoluteX()
      // Covered notes = the curve's domain. A single-voice slur spans every note of its
      // own voice between the endpoints (the phrase contour), so placement clears the whole
      // phrase rather than just the two clicked heads — and a lower voice never pushes it
      // away. A tie connects only its two heads; a cross-voice slur can't infer intermediates.
      // Both of those reduce to the endpoints.
      const coveredNotes: StaveNote[] = []
      if (isTie || !sameVoice) {
        coveredNotes.push(first, last)
      } else {
        for (let k = lo; k <= hi; k++) {
          const id = flatEventIds[k]
          if (voiceByIdFlat.get(id) !== fromVoice) continue
          const vn = vexById.get(id)
          if (vn) coveredNotes.push(vn)
        }
      }
      const middleLineY = first.getStave()?.getYForLine(2) ?? flatFirstYs[fromIdx] ?? 0
      const { direction, cp1, cp2, repFirstIdx, repLastIdx } = computeCurvePlacement({
        isTie, fromIdx, toIdx,
        firstYs: flatFirstYs, lastYs: flatLastYs,
        firstX, lastX,
        pixelSpan: Math.abs(lastX - firstX),
        coveredNotes, middleLineY,
        voiceSide: null,
        override: ov,
      })
      staveTie.setDirection(direction)
      staveTie.renderOptions.cp1 = cp1
      staveTie.renderOptions.cp2 = cp2

      // Pull the end inward past the end note's leading accidental so the incoming
      // curve clears it instead of crossing over the glyph. Negligible heads ignored.
      const endAcc      = noteExtents(last).accLeft
      const endAccShift = endAcc > 2 ? endAcc : 0

      // Manual horizontal endpoint shifts (additive on top of the accidental clearance).
      if (ov?.startDX) staveTie.renderOptions.firstXShift = ov.startDX
      staveTie.renderOptions.lastXShift = (ov?.endDX ?? 0) - endAccShift

      const firstY = flatFirstYs[repFirstIdx] ?? 0
      const lastY  = flatLastYs[repLastIdx]   ?? 0
      // Violet a staged tie/slur (its own id, or one anchored to a staged note) for the AI preview.
      if (previewIds && (previewIds.has(tie.id) || previewIds.has(tie.from.note) || previewIds.has(tie.to.note))) {
        staveTie.setStyle(PREVIEW_STYLE)
      }
      staveTie.setContext(ctx).draw()

      out.push({
        id: tie.id,
        startX: firstX + (ov?.startDX ?? 0),
        startY: firstY,
        endX: last.getAbsoluteX() + (ov?.endDX ?? 0) - endAccShift,
        endY: lastY,
        cp1,
        direction,
      })
    } catch (err) {
      console.error('Failed to draw tie', tie, err)
    }
  }
  return out
}
