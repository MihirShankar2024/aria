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
  MetricsDefaults,
} from 'vexflow'
import type { Measure, Note, Pitch, TimeSig, KeySig, Tie, Clef, NoteEvent, Part, GlyphOffset, VoiceNumber, Tuplet as TupletDef, ArticulationType } from '../../types/score'
import { measureCapacity, measureBeatCount, occupiedVoices, voiceEvents, effectiveTimeSigAt, eventBeats, displayTupletRatio } from '../beats'
import { newPitchId } from '../pitch'
import { computeCurvePlacement } from './curvePlacement'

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

function samePitch(a: Pitch, b: Pitch): boolean {
  return a.step === b.step && a.octave === b.octave && a.accidental === b.accidental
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
const LEFT_MARGIN = 10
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

// Min clear gap (px) we guarantee between a note's right edge and the next note's
// left-side accidentals — VexFlow's own minimum is too tight for dense clusters.
const ACC_GAP = 8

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

// Note-area width that guarantees no adjacent pair's glyphs (incl. accidentals and
// displaced noteheads) overlap, enforcing ACC_GAP between them plus a leading/trailing
// allowance for the outer notes' own glyphs. Falls back to VexFlow's vexMin when richer.
function accidentalAwareMinWidth(realNotes: StaveNote[], voices: Voice[], vexMin: number): number {
  if (realNotes.length === 0) return vexMin
  try {
    // getMetrics() requires pre-formatted voices; format at the bare minimum first.
    new Formatter().joinVoices(voices).format(voices, vexMin)
  } catch {
    return vexMin
  }
  const ext = realNotes.map(noteExtents)
  let floor = ext[0].accLeft
  for (let i = 0; i < realNotes.length - 1; i++) {
    floor += ext[i].rightExt + ACC_GAP + ext[i + 1].accLeft
  }
  floor += ext[ext.length - 1].rightExt
  return Math.max(vexMin, Math.ceil(floor))
}

// Per-measure note-area sizing from a built voice: the hard minimum (accidental-aware,
// the collision floor) and the blended-down "raw" preferred width. The MAX_NOTE_AREA cap
// is lifted to the floor when accidental clearance demands more than 400px.
function rawWidthFromVoice(realNotes: StaveNote[], voices: Voice[]): { min: number; raw: number } {
  const vexMin = new Formatter().joinVoices(voices).preCalculateMinTotalWidth(voices)
  const min = accidentalAwareMinWidth(realNotes, voices, vexMin)
  const cap = Math.max(MAX_NOTE_AREA, Math.ceil(min))
  const preferred = snapUp(Math.min(Math.max(Math.ceil(min * SPACING_FACTOR), MIN_NOTE_AREA), cap), SNAP_STEP)
  return { min, raw: Math.max(preferred, Math.ceil(min)) }
}

// Faint guide lines two positions above and below the staff, so high/low notes
// are easy to aim at. Drawn directly on the VexFlow SVG context after the stave.
function drawLedgerGuides(ctx: ReturnType<InstanceType<typeof Renderer>['getContext']>, stave: Stave): void {
  const x1 = stave.getNoteStartX()
  const x2 = stave.getX() + stave.getWidth()
  const lines = [-1, -2, -3, 5, 6, 7]
  ctx.save()
  ctx.setLineWidth(1)
  ctx.setStrokeStyle('rgba(0,0,0,0.22)')
  for (const ln of lines) {
    const y = stave.getYForLine(ln)
    ctx.beginPath()
    ctx.moveTo(x1, y)
    ctx.lineTo(x2, y)
    ctx.stroke()
  }
  ctx.restore()
}

// Per-measure raw note-area widths (and the VexFlow minimums) for one staff —
// the busiest-content sizing used for both single-staff and system-wide layout.
function computeColumnWidths(measures: Measure[], effTimeSigs: TimeSig[], clef: Clef = 'treble'): { raws: number[]; mins: number[] } {
  const mins: number[] = []
  const raws = measures.map((m, i) => {
    const { realNotes, voices } = buildMeasure(m, effTimeSigs[i] ?? effTimeSigs[effTimeSigs.length - 1], clef)
    if (voices.length === 0) { mins.push(0); return MIN_NOTE_AREA }
    const { min, raw } = rawWidthFromVoice(realNotes, voices)
    mins.push(min)
    return raw
  })
  return { raws, mins }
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
 * Compute one shared stave-width per measure index across ALL parts so barlines
 * line up vertically across every staff (standard system engraving). Each column
 * is still sized to its busiest content — only now "busiest" is taken across all
 * parts — preserving our content-based, blended sizing principle.
 */
export function computeSystemStaveWidths(parts: Part[], globalTimeSig: TimeSig, globalKeySig: KeySig): number[] {
  const count = parts.reduce((mx, p) => Math.max(mx, p.measures.length), 0)
  if (count === 0) return []

  const perPart = parts.map(part => {
    const effTs = part.measures.map((_, i) => effectiveTimeSigAt(part.measures, i, globalTimeSig))
    const effKs = part.measures.map((_, i) => effectiveKeySigAt(part.measures, i, globalKeySig))
    const { raws, mins } = computeColumnWidths(part.measures, effTs, part.clef)
    return { isGrand: !!part.grandStaffPartnerId, effTs, effKs, raws, mins }
  })

  const syncRaw: number[] = []
  const syncMin: number[] = []
  for (let i = 0; i < count; i++) {
    let r = MIN_NOTE_AREA, m = 0
    for (const pp of perPart) {
      r = Math.max(r, pp.raws[i] ?? MIN_NOTE_AREA)
      m = Math.max(m, pp.mins[i] ?? 0)
    }
    syncRaw.push(r); syncMin.push(m)
  }
  const maxWidth = Math.max(...syncRaw)
  const noteAreaWidths = syncRaw.map((w, i) =>
    Math.max(Math.round(w + BLEND_FACTOR * (maxWidth - w)), Math.ceil(syncMin[i])),
  )

  return noteAreaWidths.map((w, i) => {
    let decor = 0
    for (const pp of perPart) decor = Math.max(decor, decorForMeasure(pp.effKs, pp.effTs, i, pp.isGrand))
    return w + NOTE_PAD + decor
  })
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
  onsets: number[]                // sounded onset (quarter-note beats from measure start), parallel to realNotes
  capacityBeats: number           // measure capacity in quarter-note beats (the onset→x denominator)
  voices: Voice[]                 // one VexFlow Voice per occupied voice
  voiceRealNotes: StaveNote[][]   // real notes per voice, parallel to `voices` (for beams)
  voiceBeamGroups: StaveNote[][][] // per voice, beamable segments split at tuplet boundaries
  voiceNumbers: VoiceNumber[]     // voice number per entry in `voices`
  tuplets: Tuplet[]               // VexFlow tuplet objects to draw after formatting
}

const EMPTY_BUILT: BuiltMeasure = { realNotes: [], events: [], onsets: [], capacityBeats: 0, voices: [], voiceRealNotes: [], voiceBeamGroups: [], voiceNumbers: [], tuplets: [] }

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
  const onsets: number[] = []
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
    // Sounded onset (tuplet-scaled) of each event within this voice, accumulated exactly.
    let acc = 0
    for (const ev of evs) {
      onsets.push(acc)
      acc += eventBeats(ev, measure.tuplets)
    }
    tuplets.push(...buildVexTuplets(evs, vexNotes, measure.tuplets, multi ? v : undefined))
  }
  return { realNotes, events, onsets, capacityBeats: measureCapacity(timeSig), voices, voiceRealNotes, voiceBeamGroups, voiceNumbers, tuplets }
}

// Re-space a multi-voice measure so notes sit at x proportional to their sounded onset:
// shared beats line up exactly (same onset → same x) and everything else is spaced evenly
// by time. VexFlow's own cross-voice formatter keys tick contexts by reduced-fraction
// numerator, which collapses to incomparable scales once a tuplet meets a plain voice (and
// can even merge two distinct onsets onto one context), so independent polyrhythms there
// render with notes out of time order. We sidestep that entirely: each voice is formatted
// in isolation (its own contexts are monotonic and never collide), then every note's tick
// context is pinned to a time-proportional x here. Onsets are taken from our exact rational
// beat engine, so any combination of polyrhythms across the two voices is handled.
//
// A minimum-gap pass (matching the column's accidental-aware min width, which already sums
// every note's extent) keeps near-simultaneous notes from overlapping without overflowing
// the measure. Groups of notes that share an onset are kept together so shared beats stay
// aligned even when nudged.
function applyOnsetProportionalLayout(built: BuiltMeasure, formatWidth: number): void {
  const { realNotes, onsets, capacityBeats } = built
  if (realNotes.length === 0 || capacityBeats <= 0) return

  // Group note indices by exact sounded onset (rounded to absorb float noise).
  const groups = new Map<number, number[]>()
  onsets.forEach((o, i) => {
    const key = Math.round(o * 1e6) / 1e6
    const g = groups.get(key)
    if (g) g.push(i)
    else groups.set(key, [i])
  })
  const onsetKeys = [...groups.keys()].sort((a, b) => a - b)

  // Left inset so the earliest group's leading accidentals stay inside the note area.
  const firstIdxs = groups.get(onsetKeys[0]) ?? []
  const leftPad = Math.max(0, ...firstIdxs.map(i => noteExtents(realNotes[i]).accLeft))
  const usable = Math.max(formatWidth - leftPad, 1)

  let prevRight = -Infinity
  for (const onset of onsetKeys) {
    const idxs = groups.get(onset)!
    const maxLeft = Math.max(0, ...idxs.map(i => noteExtents(realNotes[i]).accLeft))
    let x = leftPad + (onset / capacityBeats) * usable
    if (x - maxLeft < prevRight + ACC_GAP) x = prevRight + ACC_GAP + maxLeft
    let groupRight = -Infinity
    for (const i of idxs) {
      realNotes[i].getTickContext().setX(x)
      groupRight = Math.max(groupRight, x + noteExtents(realNotes[i]).rightExt)
    }
    prevRight = groupRight
  }
}

// Format every voice of a built measure, draw them, generate per-voice beams, apply glyph
// nudges, and collect geometry. Shared by single-staff and grand-staff rendering. A single
// voice uses VexFlow's native layout; multi-voice measures are formatted per-voice and then
// re-spaced by sounded onset (see applyOnsetProportionalLayout) so polyrhythms align.
function formatDrawCollect(
  built: BuiltMeasure,
  stave: Stave,
  ctx: ReturnType<InstanceType<typeof Renderer>['getContext']>,
  idx: number,
  staveY: number,
  noteAreaWidth: number,
  out: {
    vexById: Map<string, StaveNote>
    noteGeometry: NoteGeometry[]
    glyphGeometry: GlyphGeometry[]
    intraChordConflicts: Array<{ noteId: string; measureIndex: number; pitchIndex: number; headIndex: number; overlapPx: number }>
  },
  previewIds?: Set<string>,
): void {
  const { voices, voiceBeamGroups, voiceNumbers, realNotes, events, tuplets } = built
  if (voices.length === 0) return
  const multi = voices.length > 1

  // Give every note its stave before formatting so VexFlow's accidental column layout
  // uses pixel-accurate line positions and clears displaced noteheads.
  voices.forEach(v => v.getTickables().forEach(t => t.setStave(stave)))
  const formatWidth = stave.getNoteEndX() - stave.getNoteStartX() - NOTE_PAD
  const targetWidth = Math.max(noteAreaWidth, formatWidth)
  if (multi) {
    // Format each voice in isolation (clean monotonic contexts), then pin every note to a
    // time-proportional x so independent polyrhythms align on shared beats.
    voices.forEach(v => new Formatter().joinVoices([v]).format([v], targetWidth))
    applyOnsetProportionalLayout(built, formatWidth)
  } else {
    new Formatter().joinVoices(voices).format(voices, targetWidth)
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
  forcedStaveWidths?: number[]
  // Event/tie ids the AI proposed this turn (staged): drawn violet as an optimistic preview.
  previewIds?: Set<string>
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
  forcedStaveWidths,
  previewIds,
}: RenderScoreOptions): StaffLayout {
  container.innerHTML = ''
  const renderer = new Renderer(container as HTMLDivElement, Renderer.Backends.SVG)
  const ctx = renderer.getContext()

  // Compute effective per-measure sigs (walk-backwards propagation).
  const effTimeSigs = measures.map((_, i) => effectiveTimeSigAt(measures, i, timeSig))
  const effKeySigs  = measures.map((_, i) => effectiveKeySigAt(measures, i, keySig))

  // Pass 1 — build voices and compute note-area widths.
  const built = measures.map((m, i) => buildMeasure(m, effTimeSigs[i], clef))
  const vexMins: number[] = []
  const rawWidths = built.map(({ realNotes, voices }) => {
    if (voices.length === 0) { vexMins.push(0); return MIN_NOTE_AREA }
    const { min, raw } = rawWidthFromVoice(realNotes, voices)
    vexMins.push(min)
    return raw
  })

  const maxWidth = Math.max(...rawWidths)
  const noteAreaWidths = rawWidths.map((w, i) => {
    const blended = Math.round(w + BLEND_FACTOR * (maxWidth - w))
    return Math.max(blended, Math.ceil(vexMins[i]))
  })

  // Compute decoration allowance per measure.
  const decorAllowance = measures.map((_, i) => {
    if (i === 0) return FIRST_MEASURE_ALLOWANCE + POST_DECOR_PAD
    const prevKey = effKeySigs[i - 1]
    const curKey  = effKeySigs[i]
    const prevTs  = effTimeSigs[i - 1]
    const curTs   = effTimeSigs[i]
    const keyChanged = prevKey.fifths !== curKey.fifths
    const tsChanged  = prevTs.beats !== curTs.beats || prevTs.beatType !== curTs.beatType
    const hasDecor = keyChanged || tsChanged
    return (keyChanged ? KEY_CHANGE_ALLOWANCE : 0) + (tsChanged ? TIME_CHANGE_ALLOWANCE : 0) + (hasDecor ? POST_DECOR_PAD : 0)
  })

  const staveWidths: number[] = forcedStaveWidths
    ? forcedStaveWidths.slice(0, measures.length)
    : measures.map((_, idx) => noteAreaWidths[idx] + NOTE_PAD + decorAllowance[idx])

  const totalWidth = LEFT_MARGIN + staveWidths.reduce((a, b) => a + b, 0) + RIGHT_MARGIN
  renderer.resize(totalWidth, STAFF_HEIGHT)

  // Pass 2 — layout and draw.
  const geometry: MeasureGeometry[] = []
  const noteGeometry: NoteGeometry[] = []
  const glyphGeometry: GlyphGeometry[] = []
  const intraChordConflicts: Array<{ noteId: string; measureIndex: number; pitchIndex: number; headIndex: number; overlapPx: number }> = []
  const tempoMarkGeometry: TempoMarkGeometry[] = []
  const decorGeometry: DecorGeometry[] = []
  const vexById = new Map<string, StaveNote>()
  let x = LEFT_MARGIN

  measures.forEach((measure, idx) => {
    const staveWidth  = staveWidths[idx]
    const effTimeSig  = effTimeSigs[idx]
    const effKeySig   = effKeySigs[idx]
    const prevKeySig  = idx > 0 ? effKeySigs[idx - 1] : null
    const prevTimeSig = idx > 0 ? effTimeSigs[idx - 1] : null

    const stave = new Stave(x, staveY, staveWidth, { spacingBetweenLinesPx: 14 })

    if (idx === 0) {
      stave.addClef(clef)
      // Key sig on first measure (skip 'C' to avoid empty key sig display for C major).
      if (effKeySig.fifths !== 0) {
        stave.addKeySignature(fifthsToVexKey(effKeySig.fifths))
        markStavePreview(stave, previewIds?.has(`keysig:${measure.id}`))
        // Clef is ~40px wide; key sig center is roughly halfway through the key sig area.
        decorGeometry.push({ kind: 'keySig', measureIndex: 0, measureId: measure.id, x: x + 65, y: staveY + 24 })
      }
      stave.addTimeSignature(`${effTimeSig.beats}/${effTimeSig.beatType}`)
      markStavePreview(stave, previewIds?.has(`timesig:${measure.id}`))
    } else {
      // Show key sig change with courtesy naturals from previous key.
      const keyChanged = prevKeySig && prevKeySig.fifths !== effKeySig.fifths
      if (keyChanged) {
        const newKey  = fifthsToVexKey(effKeySig.fifths)
        const oldKey  = fifthsToVexKey(prevKeySig!.fifths)
        stave.addKeySignature(newKey, oldKey)
        markStavePreview(stave, previewIds?.has(`keysig:${measure.id}`))
        decorGeometry.push({ kind: 'keySig', measureIndex: idx, measureId: measure.id, x: x + KEY_CHANGE_ALLOWANCE / 2, y: staveY + 24 })
      }
      // Show time sig change.
      const tsChanged = prevTimeSig && (prevTimeSig.beats !== effTimeSig.beats || prevTimeSig.beatType !== effTimeSig.beatType)
      if (tsChanged) {
        stave.addTimeSignature(`${effTimeSig.beats}/${effTimeSig.beatType}`)
        markStavePreview(stave, previewIds?.has(`timesig:${measure.id}`))
        const keyOffset = (keyChanged ? KEY_CHANGE_ALLOWANCE : 0)
        decorGeometry.push({ kind: 'timeSig', measureIndex: idx, measureId: measure.id, x: x + keyOffset + TIME_CHANGE_ALLOWANCE / 2, y: staveY + 24 })
      }
    }

    stave.setContext(ctx).draw()
    drawLedgerGuides(ctx, stave)

    // Tempo marking above the stave.
    const tempoAtMeasure = getTempoAtMeasure(measure.number, initialTempo, tempoChanges)
    const showTempo =
      (idx === 0 && initialTempo !== undefined) ||
      tempoChanges.some(tc => tc.measureNumber === measure.number)
    if (showTempo && tempoAtMeasure !== undefined) {
      tempoMarkGeometry.push({ x, y: staveY, tempo: tempoAtMeasure, measureNumber: measure.number })
    }

    formatDrawCollect(built[idx], stave, ctx, idx, staveY, noteAreaWidths[idx], {
      vexById, noteGeometry, glyphGeometry, intraChordConflicts,
    }, previewIds)

    geometry.push({ x, width: staveWidth, noteStartX: stave.getNoteStartX() })
    x += staveWidth
  })

  // Pass 3 — draw ties/slurs.
  const tieGeometry = drawTies(ties, measures, vexById, ctx, previewIds)

  return {
    width: totalWidth,
    height: STAFF_HEIGHT,
    measures: geometry,
    notes: noteGeometry,
    glyphs: glyphGeometry,
    tempoMarks: tempoMarkGeometry,
    ties: tieGeometry,
    decorations: decorGeometry,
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
  forcedStaveWidths?: number[]
  // Event/tie ids the AI proposed this turn (staged): drawn violet as an optimistic preview.
  previewIds?: Set<string>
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
  forcedStaveWidths,
  previewIds,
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
  function computeRawWidths(built: BuiltMeasure[]): number[] {
    return built.map(({ realNotes, voices }) => {
      if (voices.length === 0) return MIN_NOTE_AREA
      return rawWidthFromVoice(realNotes, voices).raw
    })
  }

  const trebleRaw = computeRawWidths(trebleBuilt)
  const bassRaw   = computeRawWidths(bassBuilt)
  const syncRaw   = Array.from({ length: count }, (_, i) => Math.max(trebleRaw[i] ?? MIN_NOTE_AREA, bassRaw[i] ?? MIN_NOTE_AREA))
  const maxWidth  = Math.max(...syncRaw)
  const noteAreaWidths = syncRaw.map(w => Math.round(w + BLEND_FACTOR * (maxWidth - w)))

  const decorAllowance = Array.from({ length: count }, (_, i) => {
    if (i === 0) return FIRST_MEASURE_ALLOWANCE + 20 + POST_DECOR_PAD // extra for brace
    const prevKey = effKeySigs[i - 1]
    const curKey  = effKeySigs[i]
    const prevTs  = effTimeSigs[i - 1]
    const curTs   = effTimeSigs[i]
    const keyChanged = prevKey && prevKey.fifths !== curKey.fifths
    const tsChanged  = prevTs && (prevTs.beats !== curTs.beats || prevTs.beatType !== curTs.beatType)
    const hasDecor = keyChanged || tsChanged
    return (keyChanged ? KEY_CHANGE_ALLOWANCE : 0) + (tsChanged ? TIME_CHANGE_ALLOWANCE : 0) + (hasDecor ? POST_DECOR_PAD : 0)
  })

  const staveWidths = forcedStaveWidths
    ? forcedStaveWidths.slice(0, count)
    : Array.from({ length: count }, (_, i) => noteAreaWidths[i] + NOTE_PAD + decorAllowance[i])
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
    const staveWidth  = staveWidths[idx]
    const effTimeSig  = effTimeSigs[idx] ?? timeSig
    const effKeySig   = effKeySigs[idx] ?? keySig
    const prevKeySig  = idx > 0 ? effKeySigs[idx - 1] : null
    const prevTimeSig = idx > 0 ? effTimeSigs[idx - 1] : null

    // Treble stave
    const trebleStave = new Stave(x, GRAND_TREBLE_Y, staveWidth, { spacingBetweenLinesPx: 14 })
    // Bass stave
    const bassStave   = new Stave(x, GRAND_BASS_Y, staveWidth, { spacingBetweenLinesPx: 14 })

    if (idx === 0) {
      trebleStave.addClef('treble')
      bassStave.addClef('bass')
      if (effKeySig.fifths !== 0) {
        const vexKey = fifthsToVexKey(effKeySig.fifths)
        trebleStave.addKeySignature(vexKey)
        bassStave.addKeySignature(vexKey)
        markStavePreview(trebleStave, previewIds?.has(`keysig:${trebleMeasures[0]?.id}`))
        markStavePreview(bassStave, previewIds?.has(`keysig:${bassMeasures[0]?.id}`))
        const trebleMeasureId = trebleMeasures[0]?.id
        if (trebleMeasureId) decorGeometry.push({ kind: 'keySig', measureIndex: 0, measureId: trebleMeasureId, x: x + 75, y: GRAND_TREBLE_Y + 24 })
      }
      trebleStave.addTimeSignature(`${effTimeSig.beats}/${effTimeSig.beatType}`)
      bassStave.addTimeSignature(`${effTimeSig.beats}/${effTimeSig.beatType}`)
      markStavePreview(trebleStave, previewIds?.has(`timesig:${trebleMeasures[0]?.id}`))
      markStavePreview(bassStave, previewIds?.has(`timesig:${bassMeasures[0]?.id}`))
    } else {
      const keyChanged = prevKeySig && prevKeySig.fifths !== effKeySig.fifths
      if (keyChanged) {
        const newKey = fifthsToVexKey(effKeySig.fifths)
        const oldKey = fifthsToVexKey(prevKeySig!.fifths)
        trebleStave.addKeySignature(newKey, oldKey)
        bassStave.addKeySignature(newKey, oldKey)
        markStavePreview(trebleStave, previewIds?.has(`keysig:${trebleMeasures[idx]?.id}`))
        markStavePreview(bassStave, previewIds?.has(`keysig:${bassMeasures[idx]?.id}`))
        const trebleMeasureId = trebleMeasures[idx]?.id
        if (trebleMeasureId) decorGeometry.push({ kind: 'keySig', measureIndex: idx, measureId: trebleMeasureId, x: x + KEY_CHANGE_ALLOWANCE / 2, y: GRAND_TREBLE_Y + 24 })
      }
      const tsChanged = prevTimeSig && (prevTimeSig.beats !== effTimeSig.beats || prevTimeSig.beatType !== effTimeSig.beatType)
      if (tsChanged) {
        trebleStave.addTimeSignature(`${effTimeSig.beats}/${effTimeSig.beatType}`)
        bassStave.addTimeSignature(`${effTimeSig.beats}/${effTimeSig.beatType}`)
        markStavePreview(trebleStave, previewIds?.has(`timesig:${trebleMeasures[idx]?.id}`))
        markStavePreview(bassStave, previewIds?.has(`timesig:${bassMeasures[idx]?.id}`))
        const trebleMeasureId = trebleMeasures[idx]?.id
        const keyOffset = (keyChanged ? KEY_CHANGE_ALLOWANCE : 0)
        if (trebleMeasureId) decorGeometry.push({ kind: 'timeSig', measureIndex: idx, measureId: trebleMeasureId, x: x + keyOffset + TIME_CHANGE_ALLOWANCE / 2, y: GRAND_TREBLE_Y + 24 })
      }
    }

    trebleStave.setContext(ctx).draw()
    bassStave.setContext(ctx).draw()
    drawLedgerGuides(ctx, trebleStave)
    drawLedgerGuides(ctx, bassStave)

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
      const showTempo =
        (idx === 0 && initialTempo !== undefined) ||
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
      formatDrawCollect(trebleBuilt[idx], trebleStave, ctx, idx, GRAND_TREBLE_Y, noteAreaWidths[idx], {
        vexById: trebleVexById, noteGeometry: trebleNoteGeometry, glyphGeometry: trebleGlyphGeometry, intraChordConflicts: trebleIntraChordConflicts,
      }, previewIds)
    }

    // Draw bass notes
    if (bassBuilt[idx]) {
      formatDrawCollect(bassBuilt[idx], bassStave, ctx, idx, GRAND_BASS_Y, noteAreaWidths[idx], {
        vexById: bassVexById, noteGeometry: bassNoteGeometry, glyphGeometry: bassGlyphGeometry, intraChordConflicts: bassIntraChordConflicts,
      }, previewIds)
    }

    measureGeometry.push({ x, width: staveWidth, noteStartX: trebleStave.getNoteStartX() })
    x += staveWidth
  }

  // Draw ties for both staves
  const trebleTieGeometry = drawTies(trebleTies, trebleMeasures, trebleVexById, ctx, previewIds)
  const bassTieGeometry   = drawTies(bassTies, bassMeasures, bassVexById, ctx, previewIds)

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
