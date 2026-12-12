import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  renderGrandStaff,
  headCenterOffset,
  EDITOR_SYSTEM_X0,
  type GrandStaffLayout,
  type NoteGeometry,
  type TieGeometry,
  type SystemLayout,
  GRAND_TREBLE_Y,
  GRAND_BASS_Y,
  GRAND_STAFF_HEIGHT,
} from '../../lib/vexflow/renderer'
import { staffYToPitch, staffStepToY, noteHasPitchAtStaffY, whichGrandStaffStave, STAVE_TOP_OFFSET, LINE_SPACING } from '../../lib/vexflow/hitTest'
import { measureBeatCount, isMeasureFull, noteCanFit, measureRemainingBeats, noteBeatDuration, incompleteVoices, effectiveTimeSigAt } from '../../lib/beats'
import type { TupletSpec } from './PolyrhythmPicker'
import { getClipboard, cloneWithFreshIds } from './clipboard'
import { planPaste } from '../../lib/editing/paste'
import { buildTie } from '../../lib/ties'
import { InsertStaff } from './InsertStaff'
import type { ScrollSync } from '../../hooks/useScrollSync'
import { slurHandlePoints, slurArcPath, hitSlurHandle, slurEditPatch, SLUR_HANDLE_R, type SlurEdit } from './slurEditing'
import { hitGlyphHandle, GLYPH_HANDLE_R, type GlyphEdit } from './accidentalEditing'
import { useDeleteTrail, TRAIL_MS, type PendingRest } from './useDeleteTrail'
import { renderGhostNote, type GhostRender } from './ghostNote'
import { normalizeMeasureRests } from '../../lib/rests'
import { selKey, selectionByEvent, isPitchSelected, type SelectionDrag } from './noteSelection'
import type { TimeSig, KeySig, Duration, Accidental, ArticulationType, NoteArticulation, Part, Note, NoteEvent, VoiceNumber, Pitch, Annotation } from '../../types/score'
import { AnnotationsLayer } from './AnnotationsLayer'
import { annotationBounds, rectHit } from '../../lib/annotations/geometry'
import { surfaceFromLayout, endAtFromX, markBoundsOnSurface } from '../../lib/annotations/beatAnchor'
import { annotationFromDrag, buildAnnotation, snapBarGlyph } from './annotationSpawn'
import { useAnnotationPlacingDrag } from './useAnnotationPlacingDrag'
import type { CatalogEntry } from '../../lib/annotations/catalog'
import { landInMeasure, landingFor, isRealPointerMove, CURSOR_SLOT_INSET, type CursorLanding, type CursorRelay } from './cursorRelay'
import { TieArcPreview, type TieSpanRelay } from './tieSpan'
import { useStaffVScroll, clampStepsDown, farGuideZone } from './useStaffVScroll'
import { StaffVScrollbar } from './StaffVScrollbar'

const EMPTY_ANNOTATIONS: Annotation[] = []
import type { ScoreAction } from '../../state/actions'

const DOT_R = 7
const CHORD_PROXIMITY_X = 20
// A flagged note's reported notehead center (cx) sits a hair right of the drawn
// notehead because notePx includes the flag, so a ghost/cursor snapped onto an
// 8th/16th lands too far right. Nudge it back left to re-center over the head.
const FLAGGED_TARGET_X_OFFSET = -5
// Accidental columns can project far left; count only part of that width for chord
// targeting so the stack zone doesn't become too sticky.
const ACCIDENTAL_ZONE_WEIGHT = 0.75
function chordProximityForBeats(beats: number): number {
  if (beats <= 0.25) return 7   // sixteenth
  if (beats <= 0.5) return 9    // eighth
  if (beats < 1) return 12      // dotted eighth (0.75)
  if (beats <= 1) return 15     // quarter
  if (beats < 2) return 17      // dotted quarter (1.5)
  return CHORD_PROXIMITY_X      // half and longer
}
const BRUSH_R = 15
const NOTEHEAD_HIT_R = 12     // px — precise click radius on a notehead (apply dot/accidental)
const NOTEHEAD_HIT_Y_TOL = 4  // px — keep half-step-above clicks from being mistaken as same head
const PLACE_DRAG_TOLERANCE_PX = 4  // px — press-and-release within this counts as a tap (places a note)

const TREBLE_TOP_Y    = GRAND_TREBLE_Y + STAVE_TOP_OFFSET
const TREBLE_BOTTOM_Y = TREBLE_TOP_Y + 4 * LINE_SPACING
const BASS_TOP_Y      = GRAND_BASS_Y + STAVE_TOP_OFFSET
const BASS_BOTTOM_Y   = BASS_TOP_Y + 4 * LINE_SPACING
const CARD_PAD_X = 16  // px — the card's px-4 horizontal padding
const CARD_PAD_Y = 32  // px — the staff viewport's py-8 vertical padding
// In-staff vertical pan: the treble+bass pair pans as one unit (see useStaffVScroll). The reach is
// measured from the treble top line up and the bass bottom line down; the inner gap is already open.
const VSCROLL_GEOM = { topLineY: TREBLE_TOP_Y, bottomLineY: BASS_BOTTOM_Y, svgHeight: GRAND_STAFF_HEIGHT, padY: CARD_PAD_Y }

// Broom highlight box offsets — tune these to align each rect with the actual glyph.
const BROOM_KEY_SIG_DY  = 30   // key signature accidentals (vertical)
const BROOM_KEY_SIG_DX  = -10  // key signature accidentals (horizontal)
const BROOM_TIME_SIG_DY = 48   // time signature digits
const BROOM_TEMPO_DY    = 8    // tempo marking text above the stave
const PANEL_EDGE_DEADBAND_PX = 10  // keep cursor from latching at panel extremes

interface HoverInfo { x: number; snapY: number; stave: 'treble' | 'bass'; isChordTarget: boolean; restTarget: { x: number; y: number } | null; noteTarget: { x: number; y: number } | null }
interface TieDrag { partId: string; fromId: string; fromPitchId: string; fromX: number; fromY: number; curX: number; curY: number; lockId: string | null; lockPitchId: string | null; lockX: number; lockY: number }

// An auxiliary glyph (accidental/dot) or tie swept by the broom, removed on release.
type BroomTarget =
  | { kind: 'glyph'; key: string; partId: string; noteId: string; pitchIndex: number; glyphKind: 'accidental' | 'dot' | 'articulation'; artType?: ArticulationType; x: number; y: number }
  | { kind: 'tie'; key: string; partId: string; tieId: string; x: number; y: number }
  | { kind: 'keySig'; key: string; measureIndex: number; measureNumber: number; x: number; y: number }
  | { kind: 'timeSig'; key: string; measureIndex: number; measureNumber: number; x: number; y: number }
  | { kind: 'tempo'; key: string; measureNumber: number; x: number; y: number }
  | { kind: 'annotation'; key: string; partId: string; annotationId: string; x: number; y: number; w: number; h: number }

// A chosen insertion point on a specific stave.
interface InsertSession {
  stave: 'treble' | 'bass'
  measureIndex: number
  gapIndex: number
  anchorX: number
}

interface KeyboardCursor {
  stepsDown: number
  x: number
  measureIndex: number
  stave: 'treble' | 'bass'
  anchorId?: string
  atEnd?: boolean
  /** The bar's id on `stave`, stamped by `setKeyboardCursor` (see StaffCanvas). */
  measureId?: string
}

interface GrandStaffCanvasProps {
  treblePart: Part
  bassPart: Part
  timeSig: TimeSig
  keySig: KeySig
  dispatch: (action: ScoreAction) => void
  /** Event/tie ids the AI proposed this turn (staged, not yet accepted): drawn purple. */
  previewIds?: Set<string>
  /** Render-only (AI review mode): no mouse/keyboard editing, no selection contribution.
   * Scrolling stays live so the staff still pans (and scrollSync keeps clones locked). */
  readOnly?: boolean
  /** Replaces the default white card background (e.g. the gold/red review tints). */
  cardClassName?: string
  selectedDuration: Duration
  selectedAccidental: Accidental
  selectedArticulation: ArticulationType | null
  isDotted: boolean
  isRest: boolean
  activeVoice?: VoiceNumber
  isTieMode: boolean
  isFillMode: boolean
  isDeleteMode: boolean
  isBroomMode: boolean
  isInsertMode: boolean
  isSharpshooterMode?: boolean
  /** When true, placed notes flow into a reserved tuplet of `tupletSpec` (polyrhythm entry). */
  tupletEntry?: boolean
  tupletSpec?: TupletSpec
  /** Free-floating expressive marks per stave + the armed Annotations tool state. */
  trebleAnnotations?: Annotation[]
  bassAnnotations?: Annotation[]
  annotationEntry?: boolean
  selectedAnnotation?: CatalogEntry | null
  editingAnnotationId?: string | null
  onAnnotationSpawned?: (id: string | null) => void
  /** When true (default), placing a note in keyboard mode advances the cursor to the next
   * beat; when false, the cursor stays on the note just placed. */
  advanceOnPlace?: boolean
  initialTempo?: number
  tempoChanges?: { measureNumber: number; tempo: number }[]
  systemLayout?: SystemLayout
  /** Page mode: the whole treble/bass parts (this canvas draws a slice), for ties and line marks
   *  crossing the system's edge. */
  fullTrebleMeasures?: Part['measures']
  fullBassMeasures?: Part['measures']
  /** Whole-part index of the first measure drawn (page mode); 0 in scroll mode. */
  measureOffset?: number
  /** Page view: this canvas is one system on a page, so it never scrolls horizontally. */
  pageMode?: boolean
  /** Page view: carries the keyboard cursor to and from the canvases drawing the other systems. */
  cursorRelay?: CursorRelay
  /** Page view: carries a tie/slur drag that leaves the system it started on. */
  tieSpanRelay?: TieSpanRelay
  scrollSync?: ScrollSync
  pendingRestIds?: Set<string>
  isSelectMode?: boolean
  selectedNoteIds?: Set<string>
  onSelectionChange?: (ids: Set<string>) => void
  // Cross-track rubber band shared across canvases (see StaffCanvas / ScoreEditor).
  selectionDrag?: SelectionDrag | null
  onSelectDragStart?: (clientX: number, clientY: number) => void
  onSelectContribute?: (sourceId: string, keys: Set<string>) => void
  /** Identity of this canvas inside the rubber band's contribution map. Page mode renders one
   *  canvas per system for the SAME staves, so the part id alone would make them clobber each other. */
  selectionSourceId?: string
  onMoveSelectionSteps?: (deltaSteps: number, keys: string[]) => void
  moveDragKeys?: Set<string>
  moveDragSteps?: number
  onMoveDragActive?: (keys: Set<string> | null, steps: number) => void
  onNotePlaced?: () => void
  onTieComplete?: () => void
  onFillComplete?: () => void
  onInsertComplete?: () => void
  /** Transcription placement (see StaffCanvas): gap picking whose click hands the gap up. */
  isTranscribePlaceMode?: boolean
  onTranscribePlace?: (partId: string, measureIndex: number, gapIndex: number) => void
  onPlaceFailed?: () => void
  onPasteFailed?: () => void
  onRestsCommitted?: (pending: PendingRest[]) => void
}

export function GrandStaffCanvas({
  treblePart,
  bassPart,
  timeSig,
  keySig,
  dispatch,
  previewIds,
  readOnly = false,
  cardClassName,
  selectedDuration,
  selectedAccidental,
  selectedArticulation,
  isDotted,
  isRest,
  activeVoice = 1,
  isTieMode,
  isFillMode,
  isDeleteMode,
  isBroomMode,
  isInsertMode: insertModeProp,
  isSharpshooterMode = false,
  tupletEntry = false,
  tupletSpec = { played: 3, inSpaceOf: 2, baseDuration: 'eighth' },
  trebleAnnotations = EMPTY_ANNOTATIONS,
  bassAnnotations = EMPTY_ANNOTATIONS,
  annotationEntry = false,
  selectedAnnotation = null,
  editingAnnotationId = null,
  onAnnotationSpawned,
  advanceOnPlace = false,
  initialTempo,
  tempoChanges = [],
  systemLayout,
  fullTrebleMeasures,
  fullBassMeasures,
  measureOffset = 0,
  scrollSync,
  pageMode = false,
  cursorRelay,
  tieSpanRelay,
  pendingRestIds,
  isSelectMode = false,
  selectedNoteIds,
  onSelectionChange,
  selectionDrag,
  onSelectDragStart,
  onSelectContribute,
  selectionSourceId,
  onMoveSelectionSteps,
  moveDragKeys,
  moveDragSteps,
  onMoveDragActive,
  onNotePlaced,
  onTieComplete,
  onFillComplete,
  onInsertComplete,
  isTranscribePlaceMode = false,
  onTranscribePlace,
  onPlaceFailed,
  onPasteFailed,
}: GrandStaffCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  // The vertically-clipped window the staff content pans inside (in-staff vertical scroll).
  const viewportRef = useRef<HTMLDivElement>(null)
  const { offset: vOffset, ensureVisible, min: vMin, max: vMax, setOffset: setVOffset, viewHeight: vViewHeight } = useStaffVScroll(scrollRef, VSCROLL_GEOM)
  const [layout, setLayout] = useState<GrandStaffLayout | null>(null)
  const [hoverInfo, setHoverInfo] = useState<HoverInfo | null>(null)
  const [tieDrag, setTieDrag] = useState<TieDrag | null>(null)
  // Page view: a tie drag that started on another system, now over this one (see StaffCanvas).
  const [spanAim, setSpanAim] = useState<{ x: number; y: number; lock: { noteId: string; pitchId: string; x: number; y: number } | null } | null>(null)
  const [slurEdit, setSlurEdit] = useState<SlurEdit | null>(null)
  const [glyphEdit, setGlyphEdit] = useState<GlyphEdit | null>(null)
  const [hoverMeasure, setHoverMeasure] = useState<number | null>(null)
  // Set when a glyph-handle drag is committed on mouseup, so the trailing click doesn't place.
  const suppressClickRef = useRef(false)
  // Mousedown coords in default note-entry mode. Placement fires on mouseup (drag-tolerant)
  // rather than the native click, which a browser swallows when a trackpad press drifts.
  const placeDownRef = useRef<{ x: number; y: number } | null>(null)
  const [markedIds, setMarkedIds] = useState<Set<string>>(new Set())
  // Transcription placement reuses Insert mode's gap picking wholesale (hover, marker, cursor).
  const isInsertMode = insertModeProp || isTranscribePlaceMode
  const [insertHover, setInsertHover] = useState<InsertSession | null>(null)
  const [insertSession, setInsertSession] = useState<InsertSession | null>(null)
  const [scrollLeft, setScrollLeft] = useState(0)
  // Drag-move of selected notes in select mode (started on a notehead). deltaSteps is
  // the snapped vertical staff-position offset (down = positive) since the press.
  const [moveDrag, setMoveDrag] = useState<{ keys: string[]; hitKey: string; startY: number; deltaSteps: number } | null>(null)
  // Broadcast this canvas's active drag up so every track previews the move together.
  useEffect(() => {
    onMoveDragActive?.(moveDrag ? new Set(moveDrag.keys) : null, moveDrag ? moveDrag.deltaSteps : 0)
  }, [moveDrag, onMoveDragActive])
  // Grey "held note/rest" glyph that rides the cursor in placement mode.
  const [ghost, setGhost] = useState<GhostRender | null>(null)
  const [keyboardCursor, setKeyboardCursor] = useState<KeyboardCursor | null>(null)
  // Arrow keys can walk the cursor past the visible window: pan the staff to keep it in view.
  const keyboardStepsDown = keyboardCursor?.stepsDown
  const keyboardStave = keyboardCursor?.stave
  useEffect(() => {
    if (keyboardStepsDown === undefined || !keyboardStave) return
    ensureVisible(staffStepToY(keyboardStepsDown, keyboardStave === 'treble' ? GRAND_TREBLE_Y : GRAND_BASS_Y))
  }, [keyboardStepsDown, keyboardStave, ensureVisible])
  const mouseInStaffRef = useRef(false)
  const layoutRef = useRef<GrandStaffLayout | null>(null)
  layoutRef.current = layout
  const hoverInfoRef = useRef<HoverInfo | null>(null)
  hoverInfoRef.current = hoverInfo
  const isSelectModeRef = useRef(isSelectMode)
  isSelectModeRef.current = isSelectMode
  // Default note-entry mode: no special tool active. Placement is driven by mousedown→mouseup.
  const isPlaceMode = !isSelectMode && !isDeleteMode && !isBroomMode && !isTieMode
    && !isSharpshooterMode && !isFillMode && !isInsertMode
  const isSharpshooterModeRef = useRef(isSharpshooterMode)
  isSharpshooterModeRef.current = isSharpshooterMode
  const keyboardCursorRef = useRef<KeyboardCursor | null>(keyboardCursor)
  keyboardCursorRef.current = keyboardCursor
  // Set by placeAt: true when the last placement appended a brand-new note/rest (vs.
  // chord-add, rest-replace, or modifier-on-existing). Lets the keyboard flow advance
  // to the next open spot after appending, while staying put when editing.
  const placementAppendedRef = useRef(false)
  // Read inside the once-bound keydown handler, so toggling it takes effect live.
  const advanceOnPlaceRef = useRef(advanceOnPlace)
  advanceOnPlaceRef.current = advanceOnPlace
  const trebleMeasuresRef = useRef(treblePart.measures)
  trebleMeasuresRef.current = treblePart.measures
  const bassMeasuresRef = useRef(bassPart.measures)
  bassMeasuresRef.current = bassPart.measures
  const timeSigRef = useRef(timeSig)
  timeSigRef.current = timeSig
  const fullTrebleMeasuresRef = useRef(fullTrebleMeasures)
  useEffect(() => { fullTrebleMeasuresRef.current = fullTrebleMeasures }, [fullTrebleMeasures])
  const fullBassMeasuresRef = useRef(fullBassMeasures)
  useEffect(() => { fullBassMeasuresRef.current = fullBassMeasures }, [fullBassMeasures])
  const measureOffsetRef = useRef(measureOffset)
  useEffect(() => { measureOffsetRef.current = measureOffset }, [measureOffset])
  const cursorRelayRef = useRef(cursorRelay)
  useEffect(() => { cursorRelayRef.current = cursorRelay }, [cursorRelay])

  const markingRef = useRef(false)
  const markedRef = useRef<Set<string>>(new Set())  // synchronous mirror of markedIds
  const clickCooldownRef = useRef(0)
  const pendingCenterRef = useRef<number | null>(null)
  const { trail, push: pushTrail } = useDeleteTrail(isDeleteMode)
  const { trail: broomTrail, push: pushBroom } = useDeleteTrail(isBroomMode)
  const broomRef = useRef<Map<string, BroomTarget>>(new Map())
  const [broomMarks, setBroomMarks] = useState<BroomTarget[]>([])
  const broomingRef = useRef(false)
  // Stave+measure briefly flashed red when a paste is rejected for overflowing the bar.
  const [failFlash, setFailFlash] = useState<{ stave: 'treble' | 'bass'; measureIndex: number } | null>(null)
  const failTimerRef = useRef<number | null>(null)

  // Page mode: whole-part events so ties crossing this system's edge draw as half-curves. Piano is
  // never transposed, so the stored measures are already display space.
  const partialTiesFrom = useMemo(
    () => (pageMode && fullTrebleMeasures && fullBassMeasures
      ? { treble: fullTrebleMeasures.flatMap(m => m.notes), bass: fullBassMeasures.flatMap(m => m.notes) }
      : undefined),
    [pageMode, fullTrebleMeasures, fullBassMeasures],
  )
  // Each stave as a mark surface (shared columns; see StaffCanvas).
  const trebleSurface = useMemo(
    () => (systemLayout ? surfaceFromLayout(fullTrebleMeasures ?? treblePart.measures, measureOffset, systemLayout, EDITOR_SYSTEM_X0, headCenterOffset()) : undefined),
    [systemLayout, fullTrebleMeasures, treblePart.measures, measureOffset],
  )
  const bassSurface = useMemo(
    () => (systemLayout ? surfaceFromLayout(fullBassMeasures ?? bassPart.measures, measureOffset, systemLayout, EDITOR_SYSTEM_X0, headCenterOffset()) : undefined),
    [systemLayout, fullBassMeasures, bassPart.measures, measureOffset],
  )
  const surfaceFor = (partId: string) => (partId === treblePart.id ? trebleSurface : bassSurface)
  // Annotations: size gesture marks while placing them (see StaffCanvas). The stave is fixed at
  // the press, so a drag that wanders onto the other stave still sizes the mark it started.
  const placingStave = (stave: 'treble' | 'bass') => (stave === 'treble'
    ? { part: treblePart, surface: trebleSurface, staveY: GRAND_TREBLE_Y }
    : { part: bassPart, surface: bassSurface, staveY: GRAND_BASS_Y })
  const placingDrag = useAnnotationPlacingDrag<'treble' | 'bass'>({
    containerRef,
    entry: selectedAnnotation,
    enabled: annotationEntry && !!selectedAnnotation && !!systemLayout && !readOnly && !isSharpshooterMode,
    tolerance: PLACE_DRAG_TOLERANCE_PX,
    onCommit: (a, b, stave) => {
      const { part, surface, staveY } = placingStave(stave)
      if (!selectedAnnotation || !surface) return
      const annotation = annotationFromDrag(selectedAnnotation, a, b, surface, staveY)
      if (!annotation) return
      dispatch({ type: 'ADD_ANNOTATION', partId: part.id, annotation })
      onAnnotationSpawned?.(null)
    },
    onTap: (a, _stave, altKey) => { placeAt(a.x, a.y, false, altKey) },
  })
  const placingDraft = useMemo(() => {
    const d = placingDrag.drag
    if (!placingDrag.showsDraft || !d || !selectedAnnotation) return null
    const { part, surface, staveY } = placingStave(d.ctx)
    const ann = surface ? annotationFromDrag(selectedAnnotation, d.a, d.b, surface, staveY, 'placing-draft') : null
    return ann ? { partId: part.id, ann } : null
  }, [placingDrag.drag, placingDrag.showsDraft, selectedAnnotation, trebleSurface, bassSurface]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!containerRef.current) return
    try {
      const result = renderGrandStaff({
        container: containerRef.current,
        trebleMeasures: treblePart.measures,
        bassMeasures: bassPart.measures,
        timeSig,
        keySig,
        trebleTies: treblePart.ties ?? [],
        bassTies: bassPart.ties ?? [],
        initialTempo,
        tempoChanges,
        systemLayout,
        previewIds,
        partialTiesFrom,
      })
      setLayout(result)
    } catch (err) {
      console.error('Grand staff render failed', err)
    }
  }, [treblePart, bassPart, timeSig, keySig, initialTempo, tempoChanges, systemLayout, previewIds, partialTiesFrom])

  // Re-render the grey cursor ghost only when the selected note params change.
  // Clef-independent glyph, so one render serves both staves.
  useEffect(() => {
    if (isTieMode || isDeleteMode || isBroomMode || isInsertMode || isSelectMode || isFillMode || isSharpshooterMode || annotationEntry) {
      setGhost(null)
      return
    }
    const nextGhost = renderGhostNote({
      duration: selectedDuration,
      dotted: isDotted,
      accidental: selectedAccidental,
      isRest,
      clef: 'treble',
      timeSig,
      keySig,
      voice: activeVoice,
    })
    setGhost(nextGhost)
  }, [selectedDuration, isDotted, selectedAccidental, isRest, timeSig, keySig, activeVoice,
      isTieMode, isDeleteMode, isBroomMode, isInsertMode, isSelectMode, isFillMode, isSharpshooterMode, annotationEntry])

  // Smoothly recenter the active measure once it drifts into the right quarter.
  useEffect(() => {
    const idx = pendingCenterRef.current
    if (idx === null || !layout) return
    pendingCenterRef.current = null
    const sc = scrollRef.current
    const g = layout.measures[idx]
    if (!sc || !g) return
    if (sc.scrollWidth <= sc.clientWidth) return
    const relRight = g.x + g.width - sc.scrollLeft
    const offLeft = g.x < sc.scrollLeft
    if (relRight <= 0.75 * sc.clientWidth && !offLeft) return
    const target = Math.max(0, Math.min(g.x + g.width / 2 - sc.clientWidth / 2, sc.scrollWidth - sc.clientWidth))
    if (scrollSync) scrollSync.scrollAllTo(target, true)
    else sc.scrollTo({ left: target, behavior: 'smooth' })
  }, [layout, scrollSync])

  // Leaving delete mode abandons any in-progress marks.
  useEffect(() => {
    if (!isDeleteMode) { markingRef.current = false; markedRef.current = new Set(); setMarkedIds(new Set()) }
  }, [isDeleteMode])

  // Leaving broom mode abandons any in-progress sweep.
  useEffect(() => {
    if (!isBroomMode) { broomingRef.current = false; broomRef.current = new Map(); setBroomMarks([]) }
  }, [isBroomMode])

  // Leaving insert mode abandons any in-progress insertion.
  useEffect(() => {
    if (!isInsertMode) { setInsertSession(null); setInsertHover(null) }
  }, [isInsertMode])

  // Leaving tie mode abandons any in-progress slur drag or handle edit.
  useEffect(() => {
    if (!isTieMode) setTieDrag(null)
  }, [isTieMode])

  // Entering select mode drops the edit cursor so it doesn't stay frozen on the staff.
  useEffect(() => {
    if (isSelectMode) setHoverInfo(null)
    if (isSelectMode) setKeyboardCursor(null)
  }, [isSelectMode])

  // Leaving sharpshooter mode abandons any in-progress handle drags.
  useEffect(() => {
    if (!isSharpshooterMode) { setGlyphEdit(null); setSlurEdit(null); return }
    setHoverInfo(null)
    setKeyboardCursor(null)
  }, [isSharpshooterMode])

  // Every cursor records the id of its bar, read from the measures it was positioned against, so a
  // later layout can find that bar again even if page view re-flowed it to another index or onto
  // another line. Only called from handlers and effects (it reads refs).
  const stampBar = useCallback((c: KeyboardCursor): KeyboardCursor =>
    ({ ...c, measureId: (c.stave === 'treble' ? trebleMeasuresRef.current : bassMeasuresRef.current)[c.measureIndex]?.id }), [])

  const fullMeasuresFor = useCallback((stave: 'treble' | 'bass') =>
    stave === 'treble' ? fullTrebleMeasuresRef.current : fullBassMeasuresRef.current, [])

  // Post the cursor to the system canvas drawing whole-part bar `global`; this canvas lets go of
  // the keyboard. False when not in page view or no such bar.
  const handOffCursor = useCallback((base: KeyboardCursor, global: number, land: CursorLanding): boolean => {
    const relay = cursorRelayRef.current
    const full = fullMeasuresFor(base.stave)
    if (!relay || !full || global < 0 || global >= full.length) return false
    relay.send({ partId: treblePart.id, measureIndex: global, land, stepsDown: base.stepsDown, stave: base.stave })
    mouseInStaffRef.current = false
    setHoverInfo(null)
    setKeyboardCursor(null)
    return true
  }, [fullMeasuresFor, treblePart.id])

  // Move the keyboard cursor into bar `local` on its stave; in page view a bar outside this
  // system hands the cursor off to the canvas that draws it. See StaffCanvas.moveCursorToMeasure.
  const moveCursorToMeasure = useCallback((base: KeyboardCursor, local: number, land: CursorLanding): KeyboardCursor | 'handedOff' | null => {
    const lay = layoutRef.current
    const bar = lay?.measures[local]
    if (lay && bar) {
      const notes = base.stave === 'treble' ? lay.trebleNotes : lay.bassNotes
      const spot = landInMeasure(notes, bar, local, land)
      return spot ? { ...base, ...spot, measureIndex: local } : null
    }
    return handOffCursor(base, measureOffsetRef.current + local, land) ? 'handedOff' : null
  }, [handOffCursor])

  // Re-derive the keyboard cursor against the current layout (see StaffCanvas.settleCursor):
  // snap to its anchor, re-pin or advance from the end slot, and follow its bar by id when page
  // view re-flows it onto another line. Returns the cursor to show, or null if it left.
  const settleCursor = useCallback((kc: KeyboardCursor): KeyboardCursor | null => {
    const lay = layoutRef.current
    if (!lay) return kc
    const ms = kc.stave === 'treble' ? trebleMeasuresRef.current : bassMeasuresRef.current
    let mIdx = kc.measureIndex
    if (kc.measureId) {
      mIdx = ms.findIndex(m => m.id === kc.measureId)
      if (mIdx === -1) {
        const global = fullMeasuresFor(kc.stave)?.findIndex(m => m.id === kc.measureId) ?? -1
        if (!handOffCursor(kc, global, landingFor(kc))) setKeyboardCursor(null)
        return null
      }
    }
    const staveNotes = kc.stave === 'treble' ? lay.trebleNotes : lay.bassNotes
    if (kc.anchorId) {
      const note = staveNotes.find(n => n.id === kc.anchorId)
      return note ? { ...kc, x: note.cx, measureIndex: note.measureIndex } : { ...kc, measureIndex: mIdx }
    }
    if (kc.atEnd) {
      const g = lay.measures[mIdx]
      if (!g) return { ...kc, measureIndex: mIdx }
      // If placing the last note just filled this bar, advance to the start of the next one
      // (on the next line too, in page view) so the cursor doesn't linger in a dead end slot.
      const here = ms[mIdx]
      if (here && isMeasureFull(here, effectiveTimeSigAt(ms, mIdx, timeSigRef.current))) {
        const moved = moveCursorToMeasure(kc, mIdx + 1, { kind: 'first' })
        if (moved === 'handedOff') return null
        if (moved) return moved
      }
      return { ...kc, x: g.x + g.width - CURSOR_SLOT_INSET, measureIndex: mIdx }
    }
    return { ...kc, measureIndex: mIdx }
  }, [handOffCursor, moveCursorToMeasure, fullMeasuresFor])

  useEffect(() => {
    if (!layout) return
    const kc = keyboardCursorRef.current
    if (!kc) return
    const next = settleCursor(kc)
    if (!next) return
    if (Math.abs(next.x - kc.x) > 0.5 || next.measureIndex !== kc.measureIndex
      || next.anchorId !== kc.anchorId || next.atEnd !== kc.atEnd) {
      setKeyboardCursor(stampBar(next))
    }
  }, [layout, settleCursor, stampBar])

  // Page view: adopt a cursor handed off by another system's canvas (see StaffCanvas).
  const pendingHandoff = cursorRelay?.pending
  useEffect(() => {
    if (!pendingHandoff || !cursorRelay || !layout || pendingHandoff.partId !== treblePart.id) return
    const stave = pendingHandoff.stave ?? 'treble'
    const local = pendingHandoff.measureIndex - measureOffset
    const count = (stave === 'treble' ? treblePart : bassPart).measures.length
    if (local < 0 || local >= count || layout.measures.length !== count) return
    const notes = stave === 'treble' ? layout.trebleNotes : layout.bassNotes
    const spot = landInMeasure(notes, layout.measures[local], local, pendingHandoff.land)
    if (!spot) return
    cursorRelay.accept(pendingHandoff)
    mouseInStaffRef.current = true
    const adopted = settleCursor({ stepsDown: pendingHandoff.stepsDown, measureIndex: local, stave, ...spot })
    if (adopted) {
      setKeyboardCursor(stampBar(adopted))
      scrollRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [pendingHandoff, cursorRelay, layout, treblePart, bassPart, measureOffset, settleCursor, stampBar])

  const commitInsert = (events: NoteEvent[]) => {
    if (insertSession) {
      const part = insertSession.stave === 'treble' ? treblePart : bassPart
      const measure = part.measures[insertSession.measureIndex]
      if (measure && events.length > 0) {
        pendingCenterRef.current = insertSession.measureIndex
        dispatch({ type: 'INSERT_EVENTS', partId: part.id, measureId: measure.id, index: insertSession.gapIndex, events })
      }
    }
    setInsertSession(null)
    onInsertComplete?.()
  }

  const getCoords = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!containerRef.current) return null
    const rect = containerRef.current.getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }

  const getMeasureIndexAtX = (x: number): number => {
    if (!layout) return -1
    for (let i = 0; i < layout.measures.length; i++) {
      const g = layout.measures[i]
      if (x >= g.x && x < g.x + g.width) return i
    }
    return layout.measures.length - 1
  }

  // Determine which stave a Y coordinate belongs to.
  const whichStave = (y: number): 'treble' | 'bass' => whichGrandStaffStave(y, GRAND_TREBLE_Y, GRAND_BASS_Y)

  // Per-note chord radius lookup: shorter durations get a tighter zone.
  const noteBeatsById = new Map<string, number>()
  for (const meas of treblePart.measures) for (const ev of meas.notes) noteBeatsById.set(ev.id, noteBeatDuration(ev))
  for (const meas of bassPart.measures) for (const ev of meas.notes) noteBeatsById.set(ev.id, noteBeatDuration(ev))
  const chordProximityFor = (id: string) => chordProximityForBeats(noteBeatsById.get(id) ?? 1)

  const nearestNoteAtX = (notes: NoteGeometry[], x: number, maxDist = Infinity, voice?: VoiceNumber): NoteGeometry | null => {
    const scaled = Number.isFinite(maxDist)
    let best: NoteGeometry | null = null
    let bestDist = Infinity
    let bestCenterDist = Infinity
    for (const n of notes) {
      if (n.type !== 'note') continue
      if (voice !== undefined && n.voice !== voice) continue
      const weightedLeftX = n.x - (n.x - n.leftX) * ACCIDENTAL_ZONE_WEIGHT
      // Distance to the note's horizontal span (incl. accidentals), 0 when inside it.
      const d = x < weightedLeftX ? weightedLeftX - x : x > n.rightX ? x - n.rightX : 0
      const centerDist = Math.abs(n.cx - x)
      const limit = scaled ? Math.min(maxDist, chordProximityFor(n.id)) : maxDist
      if (d >= limit) continue
      if (d < bestDist || (d === bestDist && centerDist < bestCenterDist)) {
        bestDist = d
        bestCenterDist = centerDist
        best = n
      }
    }
    return best
  }

  const nearestRestAtX = (notes: NoteGeometry[], x: number, maxDist = CHORD_PROXIMITY_X, voice?: VoiceNumber): NoteGeometry | null => {
    let best: NoteGeometry | null = null
    let bestDist = maxDist
    for (const n of notes) {
      if (n.type !== 'rest') continue
      if (voice !== undefined && n.voice !== voice) continue
      const d = Math.abs(n.x - x)
      if (d < bestDist) { bestDist = d; best = n }
    }
    return best
  }

  const notesForStave = (stave: 'treble' | 'bass') =>
    stave === 'treble' ? layout?.trebleNotes ?? [] : layout?.bassNotes ?? []
  const measuresForStave = (stave: 'treble' | 'bass') =>
    stave === 'treble' ? trebleMeasuresRef.current : bassMeasuresRef.current
  // Leftward nudge to re-center a snapped ghost/cursor when the target note under it
  // is flagged (8th/16th), whose reported center sits a hair right of the drawn head.
  const flaggedTargetOffset = (stave: 'treble' | 'bass', target: NoteGeometry | null) => {
    if (!target) return 0
    const ev = measuresForStave(stave)[target.measureIndex]?.notes.find(n => n.id === target.id)
    return ev?.type === 'note' && (ev.duration === 'eighth' || ev.duration === 'sixteenth')
      ? FLAGGED_TARGET_X_OFFSET
      : 0
  }
  const staveOriginY = (stave: 'treble' | 'bass') =>
    stave === 'treble' ? GRAND_TREBLE_Y : GRAND_BASS_Y

  // Find the note whose notehead sits directly under (x, y) on a stave — a precise
  // hit on the glyph (used by the dot/accidental click-to-apply path).
  const noteHeadAt = (notes: NoteGeometry[], x: number, y: number): { note: NoteGeometry; pitchIndex: number } | null => {
    const r2 = NOTEHEAD_HIT_R * NOTEHEAD_HIT_R
    let best: { note: NoteGeometry; pitchIndex: number } | null = null
    let bestDist = r2
    for (const n of notes) {
      if (n.type !== 'note') continue
      n.ys.forEach((ny, i) => {
        if (Math.abs(ny - y) > NOTEHEAD_HIT_Y_TOL) return
        const hx = n.xs[i] ?? n.x
        const d = (hx - x) * (hx - x) + (ny - y) * (ny - y)
        if (d <= bestDist) { bestDist = d; best = { note: n, pitchIndex: i } }
      })
    }
    return best
  }

  // Forgiving notehead pick for tie endpoints within one part: nearest note column by x,
  // then the head closest to the cursor y. Returns the head's event id, stable Pitch.id,
  // and drawn position (`measures` is the source part's, indexed by NoteGeometry.measureIndex).
  const nearestHeadAt = (
    notes: NoteGeometry[], measures: Part['measures'], x: number, y: number,
  ): { noteId: string; pitchId: string; x: number; y: number } | null => {
    const note = nearestNoteAtX(notes, x)
    if (!note || note.type !== 'note' || note.ys.length === 0) return null
    let bi = 0, bd = Infinity
    note.ys.forEach((ny, i) => { const d = Math.abs(ny - y); if (d < bd) { bd = d; bi = i } })
    const ev = measures[note.measureIndex]?.notes.find(n => n.id === note.id)
    if (!ev || ev.type !== 'note') return null
    const pitch = ev.pitches[bi]
    if (!pitch) return null
    return { noteId: note.id, pitchId: pitch.id, x: note.xs[bi] ?? note.x, y: note.ys[bi] ?? note.y }
  }

  // Page view tie spans (see StaffCanvas): which stave a part is, where one of its noteheads is
  // drawn on this system (null when not on it), and whether a tie from `fromId` runs forward here.
  const staveOfPart = (id: string): 'treble' | 'bass' | null =>
    id === treblePart.id ? 'treble' : id === bassPart.id ? 'bass' : null
  const headPosition = (stave: 'treble' | 'bass', noteId: string, pitchId: string): { x: number; y: number } | null => {
    const note = (stave === 'treble' ? layout?.trebleNotes : layout?.bassNotes)?.find(n => n.id === noteId)
    if (!note) return null
    const ev = (stave === 'treble' ? treblePart : bassPart).measures[note.measureIndex]?.notes.find(n => n.id === noteId)
    const i = ev?.type === 'note' ? ev.pitches.findIndex(p => p.id === pitchId) : -1
    return i === -1 ? null : { x: note.xs[i] ?? note.x, y: note.ys[i] ?? note.y }
  }
  const spanRunsForward = (stave: 'treble' | 'bass', fromId: string): boolean => {
    const whole = (stave === 'treble' ? fullTrebleMeasures : fullBassMeasures) ?? (stave === 'treble' ? treblePart : bassPart).measures
    return whole.findIndex(m => m.notes.some(n => n.id === fromId)) < measureOffset
  }

  // Apply the active modifier tool(s) — dot and/or accidental — to an existing note,
  // the accidental landing on the chord tone at the clicked staff position. onNotePlaced
  // then clears the tool selection so it doesn't carry to the next placement.
  // The sticky articulation as a fresh single-mark list for a new event (undefined when none).
  const selArt = (): NoteArticulation[] | undefined =>
    selectedArticulation ? [{ type: selectedArticulation }] : undefined

  // Toggle the sticky articulation in an event's set (stacking: add if absent, remove if present).
  const toggledArticulations = (cur: NoteArticulation[] | undefined): NoteArticulation[] => {
    const list = cur ?? []
    return list.some(a => a.type === selectedArticulation)
      ? list.filter(a => a.type !== selectedArticulation)
      : [...list, { type: selectedArticulation! }]
  }

  const applyModifierToExistingNote = (part: Part, staveY: number, clef: 'treble' | 'bass', target: NoteGeometry, clickY: number, pitchIndex?: number) => {
    const measure = part.measures[target.measureIndex]
    if (!measure) return
    const ev = measure.notes.find(n => n.id === target.id)
    if (!ev || ev.type !== 'note') return
    const patch: Partial<Note> = {}
    if (isDotted) patch.dots = 1
    if (selectedArticulation !== null) patch.articulations = toggledArticulations(ev.articulations)
    if (selectedAccidental !== null) {
      if (pitchIndex !== undefined && ev.pitches[pitchIndex]) {
        patch.pitches = ev.pitches.map((p, i) =>
          i === pitchIndex ? { ...p, accidental: selectedAccidental } : p,
        )
      } else {
        const clicked = staffYToPitch(clickY, staveY, clef)
        patch.pitches = ev.pitches.map(p =>
          p.step === clicked.step && p.octave === clicked.octave
            ? { ...p, accidental: selectedAccidental }
            : p,
        )
      }
    }
    if (patch.pitches && patch.pitches.every((p, i) =>
      p.step === ev.pitches[i].step && p.octave === ev.pitches[i].octave && p.accidental === ev.pitches[i].accidental,
    )) {
      delete patch.pitches
    }
    if (Object.keys(patch).length === 0) return
    pendingCenterRef.current = target.measureIndex
    dispatch({ type: 'UPDATE_NOTE', partId: part.id, measureId: measure.id, noteId: target.id, patch })
    onNotePlaced?.()
  }

  // Resolve a cursor x to an insertion gap within a measure on the given stave.
  const gapAtX = (stave: 'treble' | 'bass', measureIndex: number, cursorX: number): InsertSession | null => {
    if (!layout) return null
    const g = layout.measures[measureIndex]
    if (!g) return null
    const notes = stave === 'treble' ? layout.trebleNotes : layout.bassNotes
    const xs = notes.filter(n => n.measureIndex === measureIndex).map(n => n.x).sort((a, b) => a - b)
    const gapIndex = xs.filter(x => x < cursorX).length
    const leftX = gapIndex === 0 ? g.x + 8 : xs[gapIndex - 1]
    const rightX = gapIndex === xs.length ? g.x + g.width - 8 : xs[gapIndex]
    return { stave, measureIndex, gapIndex, anchorX: (leftX + rightX) / 2 }
  }

  // Mark (don't delete) every note/rest under the brush across both staves.
  const markAt = (x: number, y: number) => {
    if (!layout) return
    const r2 = BRUSH_R * BRUSH_R
    let added = false
    for (const notes of [layout.trebleNotes, layout.bassNotes]) {
      for (const n of notes) {
        if (markedRef.current.has(n.id)) continue
        const dx = n.x - x
        // Hit any notehead in a chord (or the rest glyph), not just the lowest.
        if (!n.ys.some(ny => dx * dx + (ny - y) * (ny - y) <= r2)) continue
        markedRef.current.add(n.id); added = true
      }
    }
    if (added) setMarkedIds(new Set(markedRef.current))
  }

  // On release, convert marked notes to in-place rests across both staves.
  const commitMarks = () => {
    markingRef.current = false
    const marked = markedRef.current
    markedRef.current = new Set()
    setMarkedIds(new Set())
    if (marked.size === 0 || !layout) return
    const edits: { partId: string; measureId: string; notes: NoteEvent[] }[] = []
    const removedIds: string[] = []
    const lanes: [NoteGeometry[], Part][] = [
      [layout.trebleNotes, treblePart],
      [layout.bassNotes, bassPart],
    ]
    for (const [notes, part] of lanes) {
      const byMeasure = new Map<number, Set<string>>()
      for (const n of notes) {
        if (!marked.has(n.id)) continue
        const set = byMeasure.get(n.measureIndex) ?? new Set<string>()
        set.add(n.id)
        byMeasure.set(n.measureIndex, set)
      }
      for (const [mIdx, ids] of byMeasure) {
        const measure = part.measures[mIdx]
        if (!measure) continue
        for (const id of ids) if (measure.notes.find(n => n.id === id)?.type === 'note') removedIds.push(id)
        // Remove marked notes entirely and shift the remainder left (no in-place rests).
        const newNotes = normalizeMeasureRests(measure.notes.filter(n => !ids.has(n.id)), effectiveTimeSigAt(part.measures, mIdx, timeSig), measure.id)
        edits.push({ partId: part.id, measureId: measure.id, notes: newNotes })
      }
    }
    if (edits.length === 0) return
    dispatch({ type: 'APPLY_MEASURE_NOTES', edits, removedIds })
  }

  const allTieHandles = (): { partId: string; ties: NonNullable<typeof layout>['trebleTies'] }[] =>
    layout
      ? [
          { partId: treblePart.id, ties: layout.trebleTies },
          { partId: bassPart.id, ties: layout.bassTies },
        ]
      : []

  // Accidental/dot glyph handles per stave, paired with their part and note geometry.
  const allGlyphHandles = () =>
    layout
      ? [
          { part: treblePart, glyphs: layout.trebleGlyphs, notes: layout.trebleNotes },
          { part: bassPart, glyphs: layout.bassGlyphs, notes: layout.bassNotes },
        ]
      : []

  // Broom: mark only the auxiliary glyphs/ties actually under the brush at (x, y).
  const broomAt = (x: number, y: number) => {
    if (!layout) return
    let added = false
    for (const { part, glyphs } of allGlyphHandles()) {
      for (const g of glyphs) {
        if (Math.hypot(g.x - x, g.y - y) > BRUSH_R) continue
        const key = `g:${g.noteId}:${g.pitchIndex}:${g.kind}:${g.artType ?? ''}`
        if (broomRef.current.has(key)) continue
        broomRef.current.set(key, { kind: 'glyph', key, partId: part.id, noteId: g.noteId, pitchIndex: g.pitchIndex, glyphKind: g.kind, artType: g.artType, x: g.x, y: g.y })
        added = true
      }
    }
    for (const { partId, ties } of allTieHandles()) {
      for (const geo of ties) {
        const pts = slurHandlePoints(geo)
        const near = (['start', 'end', 'apex'] as const).some(h => Math.hypot(pts[h].x - x, pts[h].y - y) <= BRUSH_R)
        if (!near) continue
        const key = `t:${geo.id}`
        if (broomRef.current.has(key)) continue
        broomRef.current.set(key, { kind: 'tie', key, partId, tieId: geo.id, x: pts.apex.x, y: pts.apex.y })
        added = true
      }
    }
    for (const d of layout.decorations) {
      if (Math.hypot(d.x - x, d.y - y) > BRUSH_R * 2) continue
      const key = `d:${d.kind}:${d.measureIndex}`
      if (broomRef.current.has(key)) continue
      const measureNumber = treblePart.measures[d.measureIndex]?.number
      if (measureNumber === undefined) continue
      broomRef.current.set(key, { kind: d.kind as 'keySig' | 'timeSig', key, measureIndex: d.measureIndex, measureNumber, x: d.x, y: d.y })
      added = true
    }
    for (const tm of layout.tempoMarks) {
      if (tm.measureNumber === 1) continue
      const tmBroomX = tm.x + 28
      const tmBroomY = tm.y - 16
      if (Math.hypot(tmBroomX - x, tmBroomY - y) > BRUSH_R * 2) continue
      const key = `tempo:${tm.measureNumber}`
      if (broomRef.current.has(key)) continue
      broomRef.current.set(key, { kind: 'tempo', key, measureNumber: tm.measureNumber, x: tmBroomX, y: tmBroomY })
      added = true
    }
    // Annotations on either stave. Register when the brush touches anywhere within the mark's
    // full bounding box, and highlight that whole area.
    for (const { part, anns, staveY } of [
      { part: treblePart, anns: trebleAnnotations, staveY: GRAND_TREBLE_Y },
      { part: bassPart, anns: bassAnnotations, staveY: GRAND_BASS_Y },
    ]) {
      for (const ann of anns) {
        const idx = part.measures.findIndex(m => m.id === ann.anchor.measureId)
        const g = idx >= 0 ? layout.measures[idx] : undefined
        const surface = surfaceFor(part.id)
        const onSurface = !ann.anchor.auto && surface ? markBoundsOnSurface(ann, surface, staveY) : undefined
        if (!onSurface && !g) continue
        const r = onSurface ?? annotationBounds(ann, g!.x, staveY)
        if (!rectHit(r, x, y, BRUSH_R)) continue
        const key = `a:${ann.id}`
        if (broomRef.current.has(key)) continue
        broomRef.current.set(key, { kind: 'annotation', key, partId: part.id, annotationId: ann.id, x: r.x, y: r.y, w: r.w, h: r.h })
        added = true
      }
    }
    if (added) setBroomMarks([...broomRef.current.values()])
  }

  // On release, remove every swept glyph (accidental → null / dot → 0) and tie.
  const commitBroom = () => {
    broomingRef.current = false
    const targets = [...broomRef.current.values()]
    broomRef.current = new Map()
    setBroomMarks([])
    if (targets.length === 0) return
    const parts = [treblePart, bassPart]
    const glyphsByNote = new Map<string, Extract<BroomTarget, { kind: 'glyph' }>[]>()
    for (const t of targets) {
      if (t.kind !== 'glyph') continue
      const arr = glyphsByNote.get(t.noteId) ?? []
      arr.push(t); glyphsByNote.set(t.noteId, arr)
    }
    for (const [noteId, gs] of glyphsByNote) {
      const partId = gs[0].partId
      const part = parts.find(p => p.id === partId)
      const measure = part?.measures.find(m => m.notes.some(n => n.id === noteId))
      const note = measure?.notes.find(n => n.id === noteId)
      if (!part || !measure || !note) continue
      const patch: Partial<Note> = {}
      // Articulations live on the event (note or rest); strip the swept types.
      const artTypes = new Set(gs.filter(g => g.glyphKind === 'articulation').map(g => g.artType))
      if (artTypes.size > 0 && note.articulations) patch.articulations = note.articulations.filter(a => !artTypes.has(a.type))
      if (note.type === 'note') {
        if (gs.some(g => g.glyphKind === 'dot')) patch.dots = 0
        const accIdx = new Set(gs.filter(g => g.glyphKind === 'accidental').map(g => g.pitchIndex))
        if (accIdx.size > 0) {
          patch.pitches = note.pitches.map((p, i) => accIdx.has(i) ? { ...p, accidental: null, accidentalOffset: undefined } : p)
        }
      }
      if (Object.keys(patch).length) dispatch({ type: 'UPDATE_NOTE', partId, measureId: measure.id, noteId, patch })
    }
    for (const t of targets) {
      if (t.kind === 'tie') dispatch({ type: 'REMOVE_TIE', partId: t.partId, tieId: t.tieId })
      if (t.kind === 'keySig') {
        if (t.measureNumber === 1) {
          dispatch({ type: 'SET_GLOBAL_KEY_SIG', keySig: { fifths: 0, mode: 'major' } })
        } else {
          dispatch({ type: 'CLEAR_MEASURE_KEY_SIG', measureNumber: t.measureNumber })
        }
      }
      if (t.kind === 'timeSig') dispatch({ type: 'CLEAR_MEASURE_TIME_SIG', measureNumber: t.measureNumber })
      if (t.kind === 'tempo') dispatch({ type: 'REMOVE_MEASURE_TEMPO', measureNumber: t.measureNumber })
      if (t.kind === 'annotation') dispatch({ type: 'DELETE_ANNOTATION', partId: t.partId, id: t.annotationId })
    }
  }

  // Cross-track rubber band (owned by ScoreEditor): hit-test both staves against the shared box
  // and report the hits up for merging. Keyed by the treble part id (unique per grand staff).
  useEffect(() => {
    // Only contribute while a drag is active; otherwise leave the committed selection untouched.
    // readOnly clones must never contribute — contributions are keyed by part id and a clone
    // would collide with (and clobber) the original's hits.
    if (readOnly || !isSelectMode || !onSelectContribute || !selectionDrag) return
    const contribId = selectionSourceId ?? treblePart.id
    if (!layout || !containerRef.current) {
      onSelectContribute(contribId, new Set())
      return
    }
    const rect = containerRef.current.getBoundingClientRect()
    const minX = Math.min(selectionDrag.sx, selectionDrag.cx) - rect.left
    const maxX = Math.max(selectionDrag.sx, selectionDrag.cx) - rect.left
    const minY = Math.min(selectionDrag.sy, selectionDrag.cy) - rect.top
    const maxY = Math.max(selectionDrag.sy, selectionDrag.cy) - rect.top
    const ids = new Set<string>()
    for (const notes of [layout.trebleNotes, layout.bassNotes]) {
      for (const n of notes) {
        if (n.type === 'rest') {
          if (n.x >= minX && n.x <= maxX && n.ys.some(y => y >= minY && y <= maxY)) ids.add(n.id)
          continue
        }
        n.ys.forEach((y, i) => {
          const hx = n.xs[i] ?? n.x
          if (hx >= minX && hx <= maxX && y >= minY && y <= maxY) ids.add(selKey(n.id, i))
        })
      }
    }
    onSelectContribute(contribId, ids)
  }, [selectionDrag, isSelectMode, layout, treblePart.id, selectionSourceId, onSelectContribute, readOnly])

  // A notehead hit on either stave (for click-select / drag-move in select mode).
  const noteHeadAtAny = (x: number, y: number): { note: NoteGeometry; pitchIndex: number } | null =>
    noteHeadAt(layout?.trebleNotes ?? [], x, y) ?? noteHeadAt(layout?.bassNotes ?? [], x, y)

  // Snapped vertical staff-position delta (each line/space = one step), down = positive.
  const snapDeltaSteps = (y: number, startY: number) =>
    Math.round((y - startY) / (LINE_SPACING / 2))

  // Commit a drag-move: shift every selected notehead diatonically by the snapped delta
  // (dragging down lowers pitch). Routed through ScoreEditor so a cross-track selection moves
  // in every track, not just this grand staff.
  const commitMove = (drag: { keys: string[]; deltaSteps: number }) => {
    onMoveSelectionSteps?.(drag.deltaSteps, drag.keys)
  }

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isRealPointerMove(e.nativeEvent)) return
    // The pointer is over this staff, so it owns the keyboard — even if a page-view cursor
    // handoff gave the keyboard to another system's canvas since it entered.
    mouseInStaffRef.current = true
    if (isSelectMode) {
      const coords = getCoords(e)
      if (!coords) return
      setHoverMeasure(getMeasureIndexAtX(coords.x))
      if (moveDrag) {
        const d = snapDeltaSteps(coords.y, moveDrag.startY)
        if (d !== moveDrag.deltaSteps) setMoveDrag({ ...moveDrag, deltaSteps: d })
        return
      }
      // The rubber band is tracked at the window level in ScoreEditor; nothing to do here.
      return
    }
    if (isDeleteMode) {
      const coords = getCoords(e)
      if (!coords) return
      pushTrail(coords.x, coords.y, markingRef.current)
      if (markingRef.current) markAt(coords.x, coords.y)
      return
    }
    if (isBroomMode) {
      const coords = getCoords(e)
      if (!coords) return
      pushBroom(coords.x, coords.y, broomingRef.current)
      if (broomingRef.current) broomAt(coords.x, coords.y)
      return
    }
    if (isFillMode) {
      const coords = getCoords(e)
      setHoverMeasure(coords ? getMeasureIndexAtX(coords.x) : null)
      return
    }
    if (isTieMode) {
      const coords = getCoords(e)
      if (!coords) { setHoverMeasure(null); return }
      setHoverMeasure(getMeasureIndexAtX(coords.x))
      const span = tieSpanRelay?.span
      const spanStave = span && !tieDrag ? staveOfPart(span.partId) : null
      if (span && spanStave) {
        // Released outside the window, where no mouseup reached us: the drag is over.
        if ((e.buttons & 1) === 0) { tieSpanRelay.end(); setSpanAim(null); return }
        const from = headPosition(spanStave, span.fromId, span.fromPitchId)
        if (from) {
          // Back on the system it started on: carry on as an ordinary drag.
          tieSpanRelay.end()
          setSpanAim(null)
          setTieDrag({
            partId: span.partId, fromId: span.fromId, fromPitchId: span.fromPitchId, fromX: from.x, fromY: from.y,
            curX: coords.x, curY: coords.y, lockId: null, lockPitchId: null, lockX: coords.x, lockY: coords.y,
          })
          return
        }
        // The tie stays on its own stave, wherever the pointer is.
        const isTreble = spanStave === 'treble'
        const head = nearestHeadAt(isTreble ? layout?.trebleNotes ?? [] : layout?.bassNotes ?? [],
          (isTreble ? treblePart : bassPart).measures, coords.x, coords.y)
        setSpanAim({ x: coords.x, y: coords.y, lock: head })
        tieSpanRelay.aim({ forward: spanRunsForward(spanStave, span.fromId), locked: head !== null })
        return
      }
      if (tieDrag) {
        // Lock the dragging end onto the nearest notehead on the source's stave, so the
        // grey preview snaps exactly where the slur will land.
        const srcIsTreble = tieDrag.partId === treblePart.id
        const srcNotes = srcIsTreble ? layout?.trebleNotes ?? [] : layout?.bassNotes ?? []
        const srcMeasures = (srcIsTreble ? treblePart : bassPart).measures
        const target = nearestHeadAt(srcNotes, srcMeasures, coords.x, coords.y)
        const sameHead = target && target.noteId === tieDrag.fromId && target.pitchId === tieDrag.fromPitchId
        const locked = target && !sameHead ? target : null
        setTieDrag({
          ...tieDrag,
          curX: coords.x,
          curY: coords.y,
          lockId: locked ? locked.noteId : null,
          lockPitchId: locked ? locked.pitchId : null,
          lockX: locked ? locked.x : coords.x,
          lockY: locked ? locked.y : coords.y,
        })
      }
      return
    }
    if (isInsertMode) {
      if (insertSession) return  // gap locked — building in the scratch staff
      const coords = getCoords(e)
      setInsertHover(coords ? gapAtX(whichStave(coords.y), getMeasureIndexAtX(coords.x), coords.x) : null)
      return
    }
    if (isSharpshooterMode) {
      const c = getCoords(e)
      setHoverMeasure(c ? getMeasureIndexAtX(c.x) : null)
      if (glyphEdit && c) { setGlyphEdit({ ...glyphEdit, curX: c.x, curY: c.y }); return }
      if (slurEdit && c) { setSlurEdit({ ...slurEdit, curX: c.x, curY: c.y }); return }
      return
    }
    const coords = getCoords(e)
    if (!coords) return
    // Deadband at the visible window's edges (the staff pans vertically inside it), so the
    // cursor doesn't latch onto a far ledger line as the pointer leaves the card.
    const vp = viewportRef.current?.getBoundingClientRect()
    if (vp && (e.clientY <= vp.top + PANEL_EDGE_DEADBAND_PX || e.clientY >= vp.bottom - PANEL_EDGE_DEADBAND_PX)) {
      setHoverInfo(null)
      setKeyboardCursor(null)
      return
    }
    setKeyboardCursor(null)
    const stave = whichStave(coords.y)
    const staveY = stave === 'treble' ? GRAND_TREBLE_Y : GRAND_BASS_Y
    const stepsDown = clampStepsDown(Math.round((coords.y - (staveY + STAVE_TOP_OFFSET)) / (LINE_SPACING / 2)))
    const snapY = staffStepToY(stepsDown, staveY)
    const notes = stave === 'treble' ? layout?.trebleNotes ?? [] : layout?.bassNotes ?? []
    if (isRest) {
      const nearNote = nearestNoteAtX(notes, coords.x, CHORD_PROXIMITY_X)
      setHoverInfo({ x: coords.x, snapY, stave, isChordTarget: false, restTarget: null, noteTarget: nearNote ? { x: nearNote.cx, y: nearNote.y } : null })
      return
    }
    const nearNote = nearestNoteAtX(notes, coords.x, CHORD_PROXIMITY_X)
    const nearRest = nearNote ? null : nearestRestAtX(notes, coords.x)
    setHoverInfo({ x: coords.x, snapY, stave, isChordTarget: !!nearNote, restTarget: nearRest ? { x: nearRest.cx, y: nearRest.y } : null, noteTarget: null })
  }

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const coords = getCoords(e)
    if (!coords) return
    if (isSelectMode) {
      // Pressing on a notehead selects/drag-moves it; pressing empty staff rubber-bands.
      const hit = noteHeadAtAny(coords.x, coords.y)
      if (hit) {
        const hitKey = selKey(hit.note.id, hit.pitchIndex)
        const keys = selectedNoteIds?.has(hitKey) ? [...selectedNoteIds] : [hitKey]
        if (!selectedNoteIds?.has(hitKey)) onSelectionChange?.(new Set([hitKey]))
        setMoveDrag({ keys, hitKey, startY: coords.y, deltaSteps: 0 })
        return
      }
      // Empty staff: begin a cross-track rubber band (owned by ScoreEditor, in client coords).
      e.preventDefault()
      onSelectDragStart?.(e.clientX, e.clientY)
      return
    }
    if (isDeleteMode) {
      if (performance.now() < clickCooldownRef.current) return
      markingRef.current = true
      pushTrail(coords.x, coords.y, true)
      markAt(coords.x, coords.y)
      return
    }
    if (isBroomMode) {
      broomingRef.current = true
      pushBroom(coords.x, coords.y, true)
      broomAt(coords.x, coords.y)
      return
    }
    if (isSharpshooterMode) {
      for (const { partId, ties } of allTieHandles()) {
        const sh = hitSlurHandle(ties, coords.x, coords.y)
        if (sh) {
          setSlurEdit({ partId, ...sh, downX: coords.x, downY: coords.y, curX: coords.x, curY: coords.y })
          return
        }
      }
      for (const { part, glyphs } of allGlyphHandles()) {
        const g = hitGlyphHandle(glyphs, coords.x, coords.y)
        if (!g) continue
        const measureId = part.measures.find(m => m.notes.some(n => n.id === g.noteId))?.id
        if (measureId) {
          setGlyphEdit({
            partId: part.id, measureId, noteId: g.noteId, pitchIndex: g.pitchIndex, kind: g.kind, artType: g.artType,
            downX: coords.x, downY: coords.y, curX: coords.x, curY: coords.y,
          })
          return
        }
      }
    }
    if (isPlaceMode && placingDrag.begin(coords, whichStave(coords.y))) return
    if (isPlaceMode) { placeDownRef.current = coords; return }
    if (!isTieMode) return
    const stave = whichStave(coords.y)
    const isTreble = stave === 'treble'
    const notes = isTreble ? layout?.trebleNotes ?? [] : layout?.bassNotes ?? []
    const part = isTreble ? treblePart : bassPart
    const head = nearestHeadAt(notes, part.measures, coords.x, coords.y)
    if (!head) return
    setTieDrag({
      partId: part.id, fromId: head.noteId, fromPitchId: head.pitchId, fromX: head.x, fromY: head.y,
      curX: coords.x, curY: coords.y, lockId: null, lockPitchId: null, lockX: coords.x, lockY: coords.y,
    })
  }

  const endErase = () => {
    if (markingRef.current) {
      commitMarks()
      clickCooldownRef.current = performance.now() + 150
    }
  }

  const handleMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    // Commit a glyph (accidental/dot) handle drag. X is stored relative to the notehead
    // anchor so the glyph stays pinned when other chord tones/accidentals are added.
    if (glyphEdit) {
      const coords = getCoords(e) ?? { x: glyphEdit.curX, y: glyphEdit.curY }
      const note = (layout?.trebleNotes ?? []).find(n => n.id === glyphEdit.noteId)
        ?? (layout?.bassNotes ?? []).find(n => n.id === glyphEdit.noteId)
      const moved = coords.x !== glyphEdit.downX || coords.y !== glyphEdit.downY
      setGlyphEdit(null)
      suppressClickRef.current = true
      if (note && moved) {
        if (glyphEdit.kind === 'articulation' && glyphEdit.artType) {
          dispatch({
            type: 'UPDATE_ARTICULATION_OFFSET', partId: glyphEdit.partId, measureId: glyphEdit.measureId,
            noteId: glyphEdit.noteId, artType: glyphEdit.artType,
            dx: coords.x - note.x, dy: coords.y - glyphEdit.downY,
          })
        } else {
          dispatch({
            type: 'UPDATE_GLYPH_OFFSET', partId: glyphEdit.partId, measureId: glyphEdit.measureId,
            noteId: glyphEdit.noteId, pitchIndex: glyphEdit.pitchIndex, kind: glyphEdit.kind as 'accidental' | 'dot',
            ax: coords.x - note.x, dy: coords.y - glyphEdit.downY,
          })
        }
      }
      return
    }
    // Commit a slur handle drag from sharpshooter mode.
    if (slurEdit) {
      const coords = getCoords(e) ?? { x: slurEdit.curX, y: slurEdit.curY }
      const part = slurEdit.partId === treblePart.id ? treblePart : bassPart
      const current = part.ties?.find(t => t.id === slurEdit.tieId)?.curve
      const patch = slurEditPatch(slurEdit, coords.x, coords.y, current)
      setSlurEdit(null)
      dispatch({ type: 'UPDATE_TIE_CURVE', partId: slurEdit.partId, tieId: slurEdit.tieId, curve: patch })
      return
    }
    if (isSelectMode) {
      if (moveDrag) {
        // No drag = a plain click: narrow the selection to the clicked notehead.
        if (moveDrag.deltaSteps !== 0) commitMove(moveDrag)
        else onSelectionChange?.(new Set([moveDrag.hitKey]))
        setMoveDrag(null)
        return
      }
      // A rubber-band drag is committed at the window level in ScoreEditor.
      return
    }
    if (isDeleteMode) { endErase(); return }
    if (isBroomMode) { if (broomingRef.current) commitBroom(); return }
    if (isPlaceMode) {
      // A press that didn't drift past the tolerance is a tap: place at the release point.
      // Driving this off mouseup (not the native click) survives trackpad presses that drag
      // a few px and would otherwise have the click swallowed by the browser.
      const down = placeDownRef.current
      placeDownRef.current = null
      const coords = getCoords(e)
      if (down && coords
        && Math.abs(coords.x - down.x) <= PLACE_DRAG_TOLERANCE_PX
        && Math.abs(coords.y - down.y) <= PLACE_DRAG_TOLERANCE_PX) {
        placeAt(coords.x, coords.y, false, e.altKey)
      }
      return
    }
    if (!isTieMode) return
    const span = tieSpanRelay?.span
    const spanStave = span && !tieDrag ? staveOfPart(span.partId) : null
    if (span && spanStave) {
      // A drag from another system released here: target on the source's stave, and the tie is
      // built against that stave's whole part (the source isn't in this slice).
      const coords = getCoords(e)
      const isTreble = spanStave === 'treble'
      const target = coords
        ? nearestHeadAt(isTreble ? layout?.trebleNotes ?? [] : layout?.bassNotes ?? [], (isTreble ? treblePart : bassPart).measures, coords.x, coords.y)
        : null
      tieSpanRelay.end()
      setSpanAim(null)
      if (!target) return
      const whole = (isTreble ? fullTrebleMeasures : fullBassMeasures) ?? (isTreble ? treblePart : bassPart).measures
      const tie = buildTie(whole, span.fromId, span.fromPitchId, target.noteId, target.pitchId)
      if (!tie) return
      dispatch({ type: 'ADD_TIES', partId: span.partId, ties: [tie] })
      onTieComplete?.()
      return
    }
    if (!tieDrag) return
    const coords = getCoords(e)
    // A grand-staff tie stays within one part: resolve the target on the source's stave.
    const srcIsTreble = tieDrag.partId === treblePart.id
    const part = srcIsTreble ? treblePart : bassPart
    const notes = srcIsTreble ? layout?.trebleNotes ?? [] : layout?.bassNotes ?? []
    const target = coords ? nearestHeadAt(notes, part.measures, coords.x, coords.y) : null
    setTieDrag(null)
    if (!target) return
    const tie = buildTie(part.measures, tieDrag.fromId, tieDrag.fromPitchId, target.noteId, target.pitchId)
    if (!tie) return
    dispatch({ type: 'ADD_TIES', partId: tieDrag.partId, ties: [tie] })
    onTieComplete?.()
  }

  // Returns the id of the note/rest placed or modified (so the keyboard cursor can
  // anchor to it), or null if nothing happened.
  const placeAt = (x: number, y: number, forceNew = false, altKey = false): string | null => {
    placementAppendedRef.current = false
    if (isSharpshooterMode) return null
    const targetVoice: VoiceNumber = altKey ? 2 : activeVoice
    const stave = whichStave(y)
    const staveY = stave === 'treble' ? GRAND_TREBLE_Y : GRAND_BASS_Y
    const part = stave === 'treble' ? treblePart : bassPart
    const notes = stave === 'treble' ? layout?.trebleNotes ?? [] : layout?.bassNotes ?? []
    const idx = getMeasureIndexAtX(x)
    const clef = stave === 'treble' ? 'treble' : 'bass'
    const snapY = staffStepToY(
      clampStepsDown(Math.round((y - (staveY + STAVE_TOP_OFFSET)) / (LINE_SPACING / 2))),
      staveY,
    )

    // Annotations tool: drop the armed mark on the stave under the cursor, anchored to its measure.
    if (annotationEntry && selectedAnnotation) {
      const measure = part.measures[idx]
      const g = layout?.measures[idx]
      if (!measure || !g) return null
      const surface = surfaceFor(part.id)
      const gi = measureOffset + idx
      const built = buildAnnotation(selectedAnnotation, measure.id, x - g.x, y - staveY, surface?.atX(gi, x))
      const edit = built.edit
      const annotation = snapBarGlyph(built.annotation, x, surface)
      if (annotation.kind === 'line' && surface) annotation.endAt = endAtFromX(surface, gi, g.x + annotation.endDX)
      dispatch({ type: 'ADD_ANNOTATION', partId: part.id, annotation })
      onAnnotationSpawned?.(edit ? annotation.id : null)
      return annotation.id
    }

    // Polyrhythm entry: a click on a reserved placeholder rest fills that exact slot (so other
    // slots can be left as rests, like normal entry); otherwise reserve a fresh tuplet here.
    if (tupletEntry) {
      const nearRest = nearestRestAtX(notes, x, CHORD_PROXIMITY_X, targetVoice)
      const targetRestId = nearRest && part.measures[nearRest.measureIndex]?.tuplets?.some(t => t.placeholderIds?.includes(nearRest.id))
        ? nearRest.id : undefined
      const mIdx = targetRestId ? nearRest!.measureIndex : idx
      const measure = part.measures[mIdx]
      if (!measure) return null
      const atIndex = measure.notes.filter(n => n.voice === targetVoice).length
      let pitches: Pitch[] | null = null
      if (!isRest) {
        const pitch = staffYToPitch(snapY, staveY, clef)
        pitches = [selectedAccidental !== null ? { ...pitch, accidental: selectedAccidental } : pitch]
      }
      const newId = crypto.randomUUID()
      placementAppendedRef.current = true
      pendingCenterRef.current = mIdx
      dispatch({
        type: 'PLACE_TUPLET_NOTE', partId: part.id, measureId: measure.id, voice: targetVoice,
        played: tupletSpec.played, inSpaceOf: tupletSpec.inSpaceOf, baseDuration: tupletSpec.baseDuration, baseDots: 0,
        duration: selectedDuration, dots: isDotted ? 1 : 0, pitches, noteId: newId, atIndex, targetRestId, articulations: selArt(),
      })
      onNotePlaced?.()
      return newId
    }

    if (!forceNew && !isRest && (isDotted || selectedAccidental !== null || selectedArticulation !== null)) {
      const hit = noteHeadAt(notes, x, snapY)
      if (hit) { applyModifierToExistingNote(part, staveY, clef, hit.note, snapY, hit.pitchIndex); return hit.note.id }
      const nearNote = nearestNoteAtX(notes, x, CHORD_PROXIMITY_X)
      if (nearNote) {
        const measure = part.measures[nearNote.measureIndex]
        const ev = measure?.notes.find(n => n.id === nearNote.id)
        if (ev?.type === 'note' && noteHasPitchAtStaffY(ev.pitches, snapY, staveY, clef)) {
          applyModifierToExistingNote(part, staveY, clef, nearNote, snapY)
          return nearNote.id
        }
      }
    }

    if (!forceNew && !isRest) {
      // Proximity restricted to the target voice so a click near another voice's note
      // starts an independent stack instead of chording onto it.
      const nearNote = nearestNoteAtX(notes, x, CHORD_PROXIMITY_X, targetVoice)
      if (nearNote) {
        const pitch = staffYToPitch(snapY, staveY, clef)
        const finalPitch = selectedAccidental !== null ? { ...pitch, accidental: selectedAccidental } : pitch
        const measure = part.measures[nearNote.measureIndex]
        const targetEv = measure?.notes.find(n => n.id === nearNote.id)
        if (measure && targetEv?.type === 'note') {
          pendingCenterRef.current = nearNote.measureIndex
          // Same rhythm in the same voice → chord tone. A different duration is a distinct
          // rhythmic event within the voice, placed right after the target.
          if (targetEv.duration === selectedDuration && targetEv.dots === (isDotted ? 1 : 0)) {
            dispatch({ type: 'ADD_CHORD_NOTE', partId: part.id, measureId: measure.id, noteId: nearNote.id, pitch: finalPitch, articulation: selectedArticulation ?? undefined })
            onNotePlaced?.()
            return nearNote.id
          }
          const candidate = { duration: selectedDuration, dots: isDotted ? 1 : 0 }
          if (!noteCanFit(measure, candidate, effectiveTimeSigAt(part.measures, nearNote.measureIndex, timeSig), targetVoice)) { onPlaceFailed?.(); return null }
          const newId = crypto.randomUUID()
          const insertIdx = measure.notes.findIndex(n => n.id === nearNote.id) + 1
          dispatch({
            type: 'INSERT_EVENTS', partId: part.id, measureId: measure.id, index: insertIdx,
            events: [{ id: newId, type: 'note', pitches: [finalPitch], duration: selectedDuration, dots: isDotted ? 1 : 0, tied: false, voice: targetVoice, articulations: selArt() }],
          })
          onNotePlaced?.()
          return newId
        }
        return null
      }
      const nearRest = nearestRestAtX(notes, x, CHORD_PROXIMITY_X, targetVoice)
      if (nearRest) {
        const pitch = staffYToPitch(snapY, staveY, clef)
        const finalPitch = selectedAccidental !== null ? { ...pitch, accidental: selectedAccidental } : pitch
        const measure = part.measures[nearRest.measureIndex]
        if (measure) {
          pendingCenterRef.current = nearRest.measureIndex
          const newId = crypto.randomUUID()
          dispatch({
            type: 'REPLACE_REST',
            partId: part.id,
            measureId: measure.id,
            restId: nearRest.id,
            note: { id: newId, type: 'note', pitches: [finalPitch], duration: selectedDuration, dots: isDotted ? 1 : 0, tied: false, voice: targetVoice, articulations: selArt() },
          })
          onNotePlaced?.()
          return newId
        }
        return null
      }
    } else if (!forceNew) {
      const nearNote = nearestNoteAtX(notes, x, CHORD_PROXIMITY_X, targetVoice)
      if (nearNote) {
        const measure = part.measures[nearNote.measureIndex]
        if (measure) {
          pendingCenterRef.current = nearNote.measureIndex
          const newId = crypto.randomUUID()
          dispatch({
            type: 'REPLACE_EVENT',
            partId: part.id,
            measureId: measure.id,
            eventId: nearNote.id,
            event: { id: newId, type: 'rest', duration: selectedDuration, dots: isDotted ? 1 : 0, voice: targetVoice, articulations: selArt() },
          })
          onNotePlaced?.()
          return newId
        }
        return null
      }
    }

    const measure = part.measures[idx]
    if (!measure) return null
    const candidate = { duration: selectedDuration, dots: isDotted ? 1 : 0 }
    if (!noteCanFit(measure, candidate, effectiveTimeSigAt(part.measures, idx, timeSig), targetVoice)) { onPlaceFailed?.(); return null }
    placementAppendedRef.current = true
    pendingCenterRef.current = idx
    const newId = crypto.randomUUID()

    if (isRest) {
      dispatch({
        type: 'ADD_REST',
        partId: part.id,
        measureId: measure.id,
        rest: { id: newId, type: 'rest', duration: selectedDuration, dots: isDotted ? 1 : 0, voice: targetVoice, articulations: selArt() },
      })
      onNotePlaced?.()
      return newId
    }

    const pitch = staffYToPitch(snapY, staveY, clef)
    const finalPitch = selectedAccidental !== null ? { ...pitch, accidental: selectedAccidental } : pitch
    dispatch({
      type: 'ADD_NOTE',
      partId: part.id,
      measureId: measure.id,
      note: {
        id: newId,
        type: 'note',
        pitches: [finalPitch],
        duration: selectedDuration,
        dots: isDotted ? 1 : 0,
        tied: false,
        voice: targetVoice,
        articulations: selArt(),
      },
    })
    onNotePlaced?.()
    return newId
  }
  // Stable ref so the keydown handler always calls the current closure.
  const placeAtRef = useRef(placeAt)
  placeAtRef.current = placeAt

  // Flash a measure red on the given stave to signal a rejected paste.
  const flashFail = (stave: 'treble' | 'bass', measureIndex: number) => {
    setFailFlash({ stave, measureIndex })
    if (failTimerRef.current !== null) window.clearTimeout(failTimerRef.current)
    failTimerRef.current = window.setTimeout(() => setFailFlash(null), 450)
  }

  // Paste the clipboard at the cursor (keyboard cursor, else mouse hover) on its stave. The
  // clipboard flows into the free space from there on, crossing barlines and splitting into
  // tied fragments as needed; rejected (red flash) only when that free run is too short.
  const pasteFromClipboard = () => {
    const clip = getClipboard()
    if (clip.length === 0 || !layout) return
    const kc = keyboardCursorRef.current
    const stave: 'treble' | 'bass' = kc?.stave ?? hoverInfoRef.current?.stave ?? 'treble'
    const cursorX = kc?.x ?? hoverInfoRef.current?.x
    if (cursorX == null) return
    const mIdx = kc?.measureIndex ?? getMeasureIndexAtX(cursorX)
    const part = stave === 'treble' ? treblePart : bassPart
    if (!part.measures[mIdx]) return
    // Plan against the whole part: in page view the free run continues onto the next line (see
    // StaffCanvas — the slice's meter is the right fallback from its first bar on).
    const full = stave === 'treble' ? fullTrebleMeasures : fullBassMeasures
    const plan = planPaste({
      partId: part.id, measures: full ?? part.measures, startIndex: measureOffset + mIdx,
      events: cloneWithFreshIds(clip), globalTimeSig: timeSig,
    })
    if (!plan.ok) {
      flashFail(stave, mIdx)
      onPasteFailed?.()
      return
    }
    pendingCenterRef.current = mIdx
    for (const a of plan.actions) dispatch(a)
  }
  const pasteRef = useRef(pasteFromClipboard)
  pasteRef.current = pasteFromClipboard

  // Ending a hover session: the pointer is no longer over this staff, so drop the edit cursor
  // and close out anything it was in the middle of.
  const leaveStaff = () => {
    mouseInStaffRef.current = false
    // Page view: a tie drag leaving its system isn't abandoned — it may end on the next line.
    if (tieDrag && tieSpanRelay) tieSpanRelay.begin({ partId: tieDrag.partId, fromId: tieDrag.fromId, fromPitchId: tieDrag.fromPitchId })
    setSpanAim(null)
    setHoverInfo(null); setTieDrag(null); setHoverMeasure(null); setKeyboardCursor(null)
    if (glyphEdit) setGlyphEdit(null)
    if (!insertSession) setInsertHover(null)
    endErase()
    if (broomingRef.current) commitBroom()
    if (moveDrag) { commitMove(moveDrag); setMoveDrag(null) }
  }
  const leaveStaffRef = useRef(leaveStaff)
  leaveStaffRef.current = leaveStaff

  // Safety net for the card's own mouseLeave. Overlays float on top of the staff — the playback
  // cursor's lane strip sits just above it and dips into the card's top padding — so the pointer
  // can pass out of the card through one of them, and a boundary event is missed entirely when
  // such an overlay is repositioned, shown or hidden under the pointer between mouse events. The
  // edit cursor then stays frozen on the staff (and the staff keeps claiming the keyboard) while
  // the mouse is elsewhere. Geometry decides instead: any mousemove whose target is outside this
  // card ends the session, whatever boundary events the card did or didn't hear.
  useEffect(() => {
    if (readOnly) return
    const onMove = (e: MouseEvent) => {
      // Content scrolling under a still pointer isn't the mouse taking over (see cursorRelay).
      // Asked first so every move is seen, keeping the last pointer position current.
      const moved = isRealPointerMove(e)
      if (!mouseInStaffRef.current || !moved) return
      const card = scrollRef.current
      const target = e.target as Node | null
      if (card && target && card.contains(target)) return
      leaveStaffRef.current()
    }
    window.addEventListener('mousemove', onMove)
    return () => window.removeEventListener('mousemove', onMove)
  }, [readOnly])

  const previewNextSlotX = (stave: 'treble' | 'bass', mIdx: number): number => {
    if (!layout) return keyboardCursor?.x ?? 0
    const g = layout.measures[mIdx]
    if (!g) return keyboardCursor?.x ?? 0
    const endSlotX = g.x + g.width - 16
    const notes = notesForStave(stave).filter(n => n.measureIndex === mIdx).sort((a, b) => a.cx - b.cx)
    if (notes.length === 0) return g.x + 16
    const events = measuresForStave(stave)[mIdx]?.notes ?? []
    const eventById = new Map(events.map(ev => [ev.id, ev]))
    const last = notes[notes.length - 1]
    const lastEvent = eventById.get(last.id)
    const lastBeats = lastEvent ? noteBeatDuration(lastEvent) : 1
    let gap = 30 * lastBeats
    if (notes.length >= 2) {
      const first = notes[0]
      let beatsToLast = 0
      for (let i = 0; i < notes.length - 1; i++) {
        const ev = eventById.get(notes[i].id)
        beatsToLast += ev ? noteBeatDuration(ev) : 1
      }
      const perBeat = beatsToLast > 0 ? (last.cx - first.cx) / beatsToLast : 30
      gap = perBeat * lastBeats
    }
    return Math.min(Math.max(last.cx + gap, last.cx + 18), endSlotX)
  }

  // Skipped entirely in readOnly (review) mode — the same part renders twice then, and a
  // second live handler would double keyboard entry.
  useEffect(() => {
    if (readOnly) return
    const handler = (e: KeyboardEvent) => {
      if (!mouseInStaffRef.current) return
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') {
        e.preventDefault()
        pasteRef.current()
        return
      }
      if (isSelectModeRef.current || isSharpshooterModeRef.current) return
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) return

      const currentLayout = layoutRef.current
      const hover = hoverInfoRef.current
      const baseCursor = (() => {
        if (keyboardCursorRef.current) return keyboardCursorRef.current
        if (!hover || !currentLayout) return null
        const baseY = staveOriginY(hover.stave) + STAVE_TOP_OFFSET
        const stepsDown = Math.round((hover.snapY - baseY) / (LINE_SPACING / 2))
        const mIdx = (() => {
          for (let i = 0; i < currentLayout.measures.length; i++) {
            const g = currentLayout.measures[i]
            if (hover.x >= g.x && hover.x < g.x + g.width) return i
          }
          return currentLayout.measures.length - 1
        })()
        return { stepsDown, x: hover.x, measureIndex: mIdx, stave: hover.stave } as KeyboardCursor
      })()
      if (!baseCursor) return

      switch (e.key) {
        case 'ArrowUp':
          e.preventDefault()
          setKeyboardCursor(stampBar({ ...baseCursor, stepsDown: clampStepsDown(baseCursor.stepsDown - 1) }))
          break
        case 'ArrowDown':
          e.preventDefault()
          setKeyboardCursor(stampBar({ ...baseCursor, stepsDown: clampStepsDown(baseCursor.stepsDown + 1) }))
          break
        case 'ArrowLeft': {
          e.preventDefault()
          if (!currentLayout) break
          const staveNotes = baseCursor.stave === 'treble' ? currentLayout.trebleNotes : currentLayout.bassNotes
          const notesInM = staveNotes
            .filter(n => n.measureIndex === baseCursor.measureIndex)
            .sort((a, b) => a.x - b.x)
          const prev = [...notesInM].reverse().find(n => n.cx < baseCursor.x - 1)
          if (prev) {
            setKeyboardCursor(stampBar({ ...baseCursor, x: prev.cx, anchorId: prev.id, atEnd: false }))
            break
          }
          // Cross into the previous bar (its last note, or end slot) — onto the previous line
          // in page view when this is the first bar on this one.
          const moved = moveCursorToMeasure(baseCursor, baseCursor.measureIndex - 1, { kind: 'last' })
          if (moved && moved !== 'handedOff') setKeyboardCursor(stampBar(moved))
          break
        }
        case 'ArrowRight': {
          e.preventDefault()
          if (!currentLayout) break
          const mIdx = baseCursor.measureIndex
          const g = currentLayout.measures[mIdx]
          const staveNotes = baseCursor.stave === 'treble' ? currentLayout.trebleNotes : currentLayout.bassNotes
          const notesInM = staveNotes
            .filter(n => n.measureIndex === mIdx)
            .sort((a, b) => a.x - b.x)
          const next = notesInM.find(n => n.cx > baseCursor.x + 1)
          if (next) {
            setKeyboardCursor(stampBar({ ...baseCursor, x: next.cx, anchorId: next.id, atEnd: false }))
            break
          }
          const measureHere = measuresForStave(baseCursor.stave)[mIdx]
          const full = measureHere ? isMeasureFull(measureHere, effectiveTimeSigAt(measuresForStave(baseCursor.stave), mIdx, timeSigRef.current)) : false
          const endSlotX = g ? g.x + g.width - 16 : baseCursor.x
          if (!full && !baseCursor.atEnd) {
            setKeyboardCursor(stampBar({ ...baseCursor, x: endSlotX, anchorId: undefined, atEnd: true }))
            break
          }
          // In page view the next bar may start the next line.
          const moved = moveCursorToMeasure(baseCursor, mIdx + 1, { kind: 'first' })
          if (moved && moved !== 'handedOff') setKeyboardCursor(stampBar(moved))
          break
        }
        case 'Enter': {
          e.preventDefault()
          const snapY = staffStepToY(baseCursor.stepsDown, staveOriginY(baseCursor.stave))
          const placedId = placeAtRef.current(baseCursor.x, snapY, baseCursor.atEnd === true)
          if (placedId) {
            // Free mouse hover (not locked into a keyboard slot): leave the cursor where
            // it was — no teleport to the end slot or placed note.
            const locked = keyboardCursorRef.current !== null
            if (!locked) {
              // do nothing — the hovering cursor stays put
            } else if (placementAppendedRef.current) {
              // Appended a new note. With auto-advance on (default), hover the next open
              // spot of that measure (if this filled the bar, the reflow effect advances to
              // the next measure). With it off, stay anchored on the note just placed.
              if (advanceOnPlaceRef.current) {
                setKeyboardCursor(stampBar({ ...baseCursor, anchorId: undefined, atEnd: true }))
              } else {
                setKeyboardCursor(stampBar({ ...baseCursor, anchorId: placedId, atEnd: false }))
              }
            } else if (!baseCursor.atEnd) {
              // Edited an existing note (chord-add / rest-replace / modifier): stay on it.
              setKeyboardCursor(stampBar({ ...baseCursor, anchorId: placedId, atEnd: false }))
            }
          }
          break
        }
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [readOnly, moveCursorToMeasure, stampBar])

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    // A glyph-handle drag just finished — swallow the synthesized click so it doesn't place.
    if (suppressClickRef.current) { suppressClickRef.current = false; return }
    if (isSelectMode || isTieMode || isDeleteMode || isBroomMode || isSharpshooterMode) return
    const coords = getCoords(e)
    if (!coords) return
    const stave = whichStave(coords.y)
    const part = stave === 'treble' ? treblePart : bassPart
    const idx = getMeasureIndexAtX(coords.x)

    if (isFillMode) {
      const measure = part.measures[idx]
      if (!measure) return
      dispatch({ type: 'FILL_MEASURE_RESTS', partId: part.id, measureId: measure.id })
      onFillComplete?.()
      return
    }

    // Insert mode: clicking a gap locks it and opens the scratch staff.
    if (isInsertMode) {
      if (insertSession) return  // already building — use ✓ / ✗
      const session = gapAtX(stave, idx, coords.x)
      const sPart = stave === 'treble' ? treblePart : bassPart
      if (!session || !sPart.measures[session.measureIndex]) return
      if (isTranscribePlaceMode) onTranscribePlace?.(sPart.id, session.measureIndex + measureOffset, session.gapIndex)
      else { setInsertSession(session); setInsertHover(null) }
      return
    }

    // Default note placement is handled on mouseup (drag-tolerant) — see handleMouseUp.
  }

  // Validity overlays for both staves
  const measureOverlays = layout?.measures.flatMap((g, i) => {
    const elems = []
    const tm = treblePart.measures[i]
    const bm = bassPart.measures[i]
    if (tm && measureBeatCount(tm) > 0.001) {
      const full = incompleteVoices(tm, effectiveTimeSigAt(treblePart.measures, i, timeSig)).length === 0
      elems.push(
        <div key={`t-${i}`} data-print-hide className="absolute pointer-events-none" style={{
          left: g.x, top: TREBLE_TOP_Y, width: g.width, height: TREBLE_BOTTOM_Y - TREBLE_TOP_Y,
          background: full ? 'rgba(34,197,94,0.06)' : 'rgba(239,68,68,0.10)',
          borderTop: `1.5px solid ${full ? 'rgba(34,197,94,0.25)' : 'rgba(239,68,68,0.35)'}`,
          borderBottom: `1.5px solid ${full ? 'rgba(34,197,94,0.25)' : 'rgba(239,68,68,0.35)'}`,
          zIndex: 5,
        }} />,
      )
    }
    if (bm && measureBeatCount(bm) > 0.001) {
      const full = incompleteVoices(bm, effectiveTimeSigAt(bassPart.measures, i, timeSig)).length === 0
      elems.push(
        <div key={`b-${i}`} data-print-hide className="absolute pointer-events-none" style={{
          left: g.x, top: BASS_TOP_Y, width: g.width, height: BASS_BOTTOM_Y - BASS_TOP_Y,
          background: full ? 'rgba(34,197,94,0.06)' : 'rgba(239,68,68,0.10)',
          borderTop: `1.5px solid ${full ? 'rgba(34,197,94,0.25)' : 'rgba(239,68,68,0.35)'}`,
          borderBottom: `1.5px solid ${full ? 'rgba(34,197,94,0.25)' : 'rgba(239,68,68,0.35)'}`,
          zIndex: 5,
        }} />,
      )
    }
    return elems
  })

  // Empty track: no notes placed in either stave (rests don't count). Show a friendly
  // hint centered over the grand staff inviting the user to start playing. Suppressed in
  // readOnly (review) mode: the staff is locked, so inviting a click would be a lie — and
  // the still-empty original shouldn't nag while the AI's staged version sits beside it.
  const isEmptyTrack =
    !readOnly &&
    (treblePart.measures.length > 0 || bassPart.measures.length > 0) &&
    treblePart.measures.every(m => m.notes.every(n => n.type !== 'note')) &&
    bassPart.measures.every(m => m.notes.every(n => n.type !== 'note'))

  const tempoOverlays = layout?.tempoMarks.map(tm => (
    <div
      key={`tempo-${tm.measureNumber}`}
      className="absolute pointer-events-none select-none"
      style={{ left: tm.x + 4, top: GRAND_TREBLE_Y - 22, zIndex: 10 }}
    >
      {/* Violet when this tempo is an AI-staged (not-yet-accepted) edit, matching the staff glyphs. */}
      <span
        className="text-[11px] font-medium"
        style={{ color: previewIds?.has(`tempo:${tm.measureNumber}`) ? 'rgb(139,92,246)' : 'rgba(0,0,0,0.7)' }}
      >♩ = {tm.tempo}</span>
    </div>
  ))

  const activeHover: HoverInfo | null = (() => {
    if (!keyboardCursor) return hoverInfo
    const snapY = staffStepToY(keyboardCursor.stepsDown, staveOriginY(keyboardCursor.stave))
    if (keyboardCursor.atEnd) {
      return {
        x: previewNextSlotX(keyboardCursor.stave, keyboardCursor.measureIndex),
        snapY,
        stave: keyboardCursor.stave,
        isChordTarget: false,
        restTarget: null,
        noteTarget: null,
      }
    }
    const notes = notesForStave(keyboardCursor.stave)
    const nearNote = nearestNoteAtX(notes, keyboardCursor.x, CHORD_PROXIMITY_X)
    const nearRest = nearNote ? null : nearestRestAtX(notes, keyboardCursor.x)
    return {
      x: keyboardCursor.x + (!isRest && nearNote ? flaggedTargetOffset(keyboardCursor.stave, nearNote) : 0),
      snapY,
      stave: keyboardCursor.stave,
      isChordTarget: !isRest && !!nearNote,
      restTarget: !isRest && nearRest ? { x: nearRest.cx, y: nearRest.y } : null,
      noteTarget: isRest && nearNote ? { x: nearNote.cx, y: nearNote.y } : null,
    }
  })()


  // Far ledger guides fade in on the side (of the stave) the cursor — keyboard first, else mouse — has reached.
  const cursorStave = keyboardCursor?.stave ?? hoverInfo?.stave
  const farGuides = cursorStave && farGuideZone(
    keyboardCursor?.stepsDown ??
      (hoverInfo ? Math.round((hoverInfo.snapY - ((hoverInfo.stave === 'treble' ? GRAND_TREBLE_Y : GRAND_BASS_Y) + STAVE_TOP_OFFSET)) / (LINE_SPACING / 2)) : null),
    cursorStave === 'treble' ? 0 : 1,
  )

  return (
    <div className="relative">
    <div
      ref={el => { scrollRef.current = el; scrollSync?.register(el) }}
      data-staff-card="grand"
      onScroll={() => { if (scrollRef.current) { scrollSync?.onScroll(scrollRef.current); setScrollLeft(scrollRef.current.scrollLeft) } }}
      className={
        `relative ${cardClassName ?? (pageMode ? 'bg-transparent' : 'bg-white')} rounded-lg px-4 ` +
        `${pageMode ? 'overflow-hidden' : 'overflow-x-auto'} block w-full select-none ` +
        (readOnly ? 'cursor-default' : isTieMode || isFillMode || isDeleteMode || isInsertMode ? 'cursor-pointer' : 'cursor-crosshair')
      }
      style={{ minHeight: GRAND_STAFF_HEIGHT + 64 }}
      onClick={readOnly ? undefined : handleClick}
      onMouseDown={readOnly ? undefined : handleMouseDown}
      onMouseUp={readOnly ? undefined : handleMouseUp}
      onMouseMove={readOnly ? undefined : handleMouseMove}
      onMouseEnter={readOnly ? undefined : () => { mouseInStaffRef.current = true }}
      onMouseLeave={readOnly ? undefined : leaveStaff}
    >
      {/* Vertical window: clips the panned content top/bottom (x stays visible so the card's own
          horizontal scroll still works). Its py-8 is the old card padding, so at rest nothing moves. */}
      <div ref={viewportRef} className="py-8 overflow-y-clip">
      <div className="relative inline-block" data-far-guides={farGuides || undefined} style={vOffset ? { top: -vOffset } : undefined}>
        {/* The SVG may draw past its own box (far ledger notes) into the viewport's padding. */}
        <div ref={containerRef} data-staff-origin className="[&>svg]:overflow-visible" />

        {layout && [
          { part: treblePart, anns: trebleAnnotations, staveY: GRAND_TREBLE_Y },
          { part: bassPart, anns: bassAnnotations, staveY: GRAND_BASS_Y },
        ].map(({ part, anns, staveY }) => (
          <AnnotationsLayer
            key={part.id}
            partId={part.id}
            annotations={anns}
            measureX={mId => {
              const i = part.measures.findIndex(m => m.id === mId)
              return i >= 0 && layout.measures[i] ? layout.measures[i].x : null
            }}
            measureNumber={mId => part.measures.find(m => m.id === mId)?.number ?? null}
            surface={surfaceFor(part.id)}
            measureAtX={x => {
              const i = getMeasureIndexAtX(x)
              const m = part.measures[i]
              const g = layout.measures[i]
              return m && g ? { measureId: m.id, measureX: g.x } : null
            }}
            staveY={staveY}
            isSharpshooterMode={isSharpshooterMode}
            draft={placingDraft?.partId === part.id ? placingDraft.ann : null}
            editingId={editingAnnotationId}
            setEditingId={id => onAnnotationSpawned?.(id)}
            dispatch={dispatch}
          />
        ))}

        {measureOverlays}
        {tempoOverlays}

        {/* Rejected-paste flash on the target stave. */}
        {failFlash && layout?.measures[failFlash.measureIndex] && (() => {
          const g = layout.measures[failFlash.measureIndex]
          const top = failFlash.stave === 'treble' ? TREBLE_TOP_Y : BASS_TOP_Y
          const h = failFlash.stave === 'treble' ? TREBLE_BOTTOM_Y - TREBLE_TOP_Y : BASS_BOTTOM_Y - BASS_TOP_Y
          return (
            <div
              className="absolute pointer-events-none"
              style={{
                left: g.x, top, width: g.width, height: h,
                background: 'rgba(239,68,68,0.22)',
                border: '1.5px solid rgba(239,68,68,0.7)',
                zIndex: 17,
              }}
            />
          )
        })()}

        {/* Violet highlights for selected noteheads (per-pitch). */}
        {selectedNoteIds && layout && (() => {
          const byEvent = selectionByEvent(selectedNoteIds)
          // Drag preview broadcast from the grabbed canvas, so this grand staff shifts its selected
          // heads in sync even when the grabbed note lives in another track.
          const moveByEvent = moveDragKeys && moveDragKeys.size > 0 ? selectionByEvent(moveDragKeys) : null
          const moveDy = (moveDragSteps ?? 0) * (LINE_SPACING / 2)
          return [...layout.trebleNotes, ...layout.bassNotes].flatMap(n => {
            const sel = byEvent.get(n.id)
            if (!sel) return []
            const dyFor = (i: number) =>
              moveByEvent && isPitchSelected(moveByEvent, n.id, i) ? moveDy : 0
            if (n.type === 'rest' || sel === 'all') {
              const topY = Math.min(...n.ys), botY = Math.max(...n.ys)
              return [(
                <div key={`sel-${n.id}`} className="absolute pointer-events-none"
                  style={{ left: n.cx - 10, top: topY - 10 + dyFor(0), width: 20, height: (botY - topY) + 20, borderRadius: 10,
                    background: 'rgba(139,92,246,0.30)', boxShadow: '0 0 10px 4px rgba(139,92,246,0.35)', zIndex: 18 }} />
              )]
            }
            return [...sel].map(i => {
              const hx = n.xs[i] ?? n.x, hy = n.ys[i]
              return (
                <div key={`sel-${n.id}-${i}`} className="absolute pointer-events-none"
                  style={{ left: hx - 10, top: hy - 10 + dyFor(i), width: 20, height: 20, borderRadius: 10,
                    background: 'rgba(139,92,246,0.30)', boxShadow: '0 0 10px 4px rgba(139,92,246,0.35)', zIndex: 18 }} />
              )
            })
          })
        })()}

        {/* Grey ghost noteheads while dragging selected heads up/down (real displaced x). Driven
            by the broadcast drag so every track previews, not just the grabbed one. */}
        {moveDragKeys && moveDragKeys.size > 0 && layout && (() => {
          const byEvent = selectionByEvent(moveDragKeys)
          const dy = (moveDragSteps ?? 0) * (LINE_SPACING / 2)
          return (
            <svg className="absolute pointer-events-none" style={{ left: 0, top: 0, width: '100%', height: '100%', zIndex: 19, overflow: 'visible' }}>
              {[...layout.trebleNotes, ...layout.bassNotes].flatMap(n => {
                if (n.type !== 'note') return []
                return n.ys.flatMap((y, i) => {
                  if (!isPitchSelected(byEvent, n.id, i)) return []
                  const hx = n.xs[i] ?? n.x
                  return [(
                    <ellipse
                      key={`drag-${n.id}-${i}`}
                      cx={hx} cy={y + dy} rx={6} ry={4.5}
                      transform={`rotate(-20 ${hx} ${y + dy})`}
                      fill="rgba(120,120,120,0.55)"
                    />
                  )]
                })
              })}
            </svg>
          )
        })()}

        {/* The rubber-band box is rendered once by ScoreEditor (client coords) so it spans tracks. */}

        {/* Red highlights: marked-for-delete (during drag) and pending rests (after release) */}
        {layout && [...layout.trebleNotes, ...layout.bassNotes].map(n => {
          if (!markedIds.has(n.id) && !pendingRestIds?.has(n.id)) return null
          const topY = Math.min(...n.ys)
          const botY = Math.max(...n.ys)
          return (
            <div
              key={`red-${n.id}`}
              className="absolute pointer-events-none"
              style={{
                left: n.cx - 10, top: topY - 10, width: 20, height: (botY - topY) + 20, borderRadius: 10,
                background: 'rgba(239,68,68,0.30)', boxShadow: '0 0 10px 4px rgba(239,68,68,0.35)', zIndex: 18,
              }}
            />
          )
        })}

        {isFillMode && hoverMeasure !== null && layout?.measures[hoverMeasure] && (['treble', 'bass'] as const).map(stave => {
          const top  = stave === 'treble' ? TREBLE_TOP_Y : BASS_TOP_Y
          const h    = stave === 'treble' ? TREBLE_BOTTOM_Y - TREBLE_TOP_Y : BASS_BOTTOM_Y - BASS_TOP_Y
          return (
            <div key={stave} className="absolute pointer-events-none" style={{
              left: layout.measures[hoverMeasure].x, top, width: layout.measures[hoverMeasure].width, height: h,
              background: 'rgba(139,92,246,0.18)', border: '1.5px solid rgba(139,92,246,0.6)', zIndex: 15,
            }} />
          )
        })}

        {tieDrag && (() => {
          // Both ends ride a notehead: the source, and the nearest note under the
          // cursor (lockX/lockY). Draw the slur as a grey arc — the shape it will
          // engrave to — rather than a straight line.
          const x1 = tieDrag.fromX, y1 = tieDrag.fromY
          const x2 = tieDrag.lockX, y2 = tieDrag.lockY
          const mx = (x1 + x2) / 2
          const my = Math.min(y1, y2) - 28
          const locked = tieDrag.lockId !== null
          return (
            <svg className="absolute pointer-events-none" style={{ left: 0, top: 0, width: '100%', height: '100%', zIndex: 25, overflow: 'visible' }}>
              <path
                d={`M ${x1} ${y1} Q ${mx} ${my} ${x2} ${y2}`}
                fill="none" stroke="rgba(120,120,120,0.7)" strokeWidth={2.5} strokeLinecap="round"
                strokeDasharray={locked ? undefined : '4 3'}
              />
              <circle cx={x1} cy={y1} r={4} fill="rgba(120,120,120,0.8)" />
              <circle cx={x2} cy={y2} r={4} fill={locked ? 'rgba(120,120,120,0.8)' : 'rgba(120,120,120,0.4)'} />
            </svg>
          )
        })()}

        {/* Replace-on-note target (rest mode): ring the note the next click will overwrite. */}
        {activeHover?.noteTarget && isRest && !isTieMode && !isDeleteMode && !isBroomMode && !isInsertMode && !isSelectMode && !isSharpshooterMode && (
          <div
            className="absolute pointer-events-none rounded-md"
            style={{
              left: activeHover.noteTarget.x - 12,
              top: activeHover.noteTarget.y - 16,
              width: 24,
              height: 32,
              border: '1.5px solid rgba(139,92,246,0.7)',
              background: 'rgba(139,92,246,0.10)',
              zIndex: 16,
            }}
          />
        )}

        {/* Page view: a tie drag spanning systems previews as its two engraved halves (see
            StaffCanvas), on the source's stave. */}
        {tieSpanRelay?.span && staveOfPart(tieSpanRelay.span.partId) && layout && layout.measures.length > 0 && (() => {
          const span = tieSpanRelay.span
          const stave = staveOfPart(span.partId)!
          const first = layout.measures[0]
          const last = layout.measures[layout.measures.length - 1]
          const left = first.x, right = last.x + last.width
          const from = headPosition(stave, span.fromId, span.fromPitchId)
          if (from) {
            const forward = span.target?.forward ?? true
            return <TieArcPreview x1={from.x} y1={from.y} x2={forward ? right : left} y2={from.y}
              locked={span.target?.locked ?? false} dots={[true, false]} lift={20} />
          }
          if (!spanAim) return null
          const end = spanAim.lock ?? spanAim
          return <TieArcPreview x1={spanRunsForward(stave, span.fromId) ? left : right} y1={end.y} x2={end.x} y2={end.y}
            locked={spanAim.lock !== null} dots={[false, true]} lift={20} />
        })()}

        {/* Replace-on-rest target: ring the rest the next click will overwrite. */}
        {activeHover?.restTarget && !isRest && !isTieMode && !isDeleteMode && !isBroomMode && !isInsertMode && !isSelectMode && !isSharpshooterMode && (
          <div
            className="absolute pointer-events-none rounded-md"
            style={{
              left: activeHover.restTarget.x - 12,
              top: activeHover.restTarget.y - 16,
              width: 24,
              height: 32,
              border: '1.5px solid rgba(139,92,246,0.7)',
              background: 'rgba(139,92,246,0.10)',
              zIndex: 16,
            }}
          />
        )}

        {activeHover && !isTieMode && !isDeleteMode && !isBroomMode && !isInsertMode && !isSelectMode && !isSharpshooterMode && (
          ghost ? (
            <>
              {/* Keep the normal cursor dot visible as the ghost-note anchor point. */}
              <div
                className="absolute pointer-events-none rounded-full"
                style={{
                  left: activeHover.x - DOT_R,
                  top: activeHover.snapY - DOT_R,
                  width: DOT_R * 2,
                  height: DOT_R * 2,
                  background: activeHover.isChordTarget
                    ? 'rgba(251,191,36,0.85)'
                    : 'rgba(139,92,246,0.75)',
                  boxShadow: activeHover.isChordTarget
                    ? '0 0 14px 7px rgba(251,191,36,0.30)'
                    : '0 0 14px 7px rgba(139,92,246,0.35)',
                  zIndex: 19,
                }}
              />
              {/* Grey held-note glyph, notehead centered on the snapped cursor. */}
              <svg
                className="absolute pointer-events-none"
                style={{ left: 0, top: 0, width: '100%', height: '100%', zIndex: 20, overflow: 'visible' }}
              >
                <g
                  transform={`translate(${activeHover.x - ghost.anchorX} ${activeHover.snapY - ghost.anchorY})`}
                  opacity={0.4}
                  dangerouslySetInnerHTML={{ __html: ghost.html }}
                />
              </svg>
            </>
          ) : !isRest && (
            <div
              className="absolute pointer-events-none rounded-full"
              style={{
                left: activeHover.x - DOT_R,
                top: activeHover.snapY - DOT_R,
                width: DOT_R * 2,
                height: DOT_R * 2,
                background: activeHover.isChordTarget ? 'rgba(251,191,36,0.85)' : 'rgba(139,92,246,0.75)',
                boxShadow: activeHover.isChordTarget ? '0 0 14px 7px rgba(251,191,36,0.30)' : '0 0 14px 7px rgba(139,92,246,0.35)',
                zIndex: 20,
              }}
            />
          )
        )}

        {/* Slur edit handles (tie mode) — only for ties whose measure(s) the cursor
            is over, so handles don't clutter unrelated measures. The tie being
            dragged stays visible regardless. */}
        {isSharpshooterMode && allTieHandles().flatMap(({ ties }) =>
          ties.flatMap(geo => {
            const editing = slurEdit?.tieId === geo.id
            const startM = getMeasureIndexAtX(geo.startX)
            const endM = getMeasureIndexAtX(geo.endX)
            const hovered = hoverMeasure !== null && hoverMeasure >= startM && hoverMeasure <= endM
            if (!editing && !hovered) return []
            const pts = slurHandlePoints(geo)
            return (['start', 'end', 'apex'] as const).map(h => {
              const live = editing && slurEdit!.handle === h
              const cx = live ? slurEdit!.curX : pts[h].x
              const cy = live ? slurEdit!.curY : pts[h].y
              const apex = h === 'apex'
              return (
                <div
                  key={geo.id + h}
                  className="absolute rounded-full"
                  style={{
                    left: cx - SLUR_HANDLE_R / 2,
                    top: cy - SLUR_HANDLE_R / 2,
                    width: SLUR_HANDLE_R,
                    height: SLUR_HANDLE_R,
                    background: apex ? 'rgba(139,92,246,0.9)' : 'rgba(139,92,246,0.55)',
                    border: '1.5px solid white',
                    boxShadow: '0 0 6px rgba(139,92,246,0.5)',
                    cursor: 'grab',
                    zIndex: 28,
                  }}
                />
              )
            })
          }),
        )}

        {/* Accidental/dot adjust handles — only for glyphs in the hovered measure. The
            glyph being dragged follows the cursor. */}
        {isSharpshooterMode && allGlyphHandles().flatMap(({ glyphs, notes }) =>
          glyphs.map(g => {
            const editing = glyphEdit?.noteId === g.noteId && glyphEdit?.pitchIndex === g.pitchIndex && glyphEdit?.kind === g.kind && glyphEdit?.artType === g.artType
            const note = notes.find(n => n.id === g.noteId)
            const hovered = note != null && hoverMeasure === note.measureIndex
            if (!editing && !hovered) return null
            const cx = editing ? glyphEdit!.curX : g.x
            const cy = editing ? glyphEdit!.curY : g.y
            return (
              <div
                key={g.noteId + g.kind + g.pitchIndex}
                className="absolute rounded-full"
                style={{
                  left: cx - GLYPH_HANDLE_R / 2,
                  top: cy - GLYPH_HANDLE_R / 2,
                  width: GLYPH_HANDLE_R,
                  height: GLYPH_HANDLE_R,
                  background: editing ? 'rgba(139,92,246,0.9)' : 'rgba(139,92,246,0.45)',
                  border: '1.5px solid white',
                  boxShadow: '0 0 6px rgba(139,92,246,0.5)',
                  cursor: 'grab',
                  zIndex: 28,
                }}
              />
            )
          }),
        )}

        {/* Delete brush trail */}
        {isDeleteMode && trail.length > 0 && (
          <svg className="absolute pointer-events-none" style={{ left: 0, top: 0, width: '100%', height: '100%', zIndex: 30, overflow: 'visible' }}>
            {trail.map((p, i) => {
              const age = (performance.now() - p.born) / TRAIL_MS
              const op = Math.max(0, 1 - age)
              const r = 2 + op * 7
              const rgb = p.pressed ? '239,68,68' : '148,163,184'
              return <circle key={`${p.born}-${i}`} cx={p.x} cy={p.y} r={r} fill={`rgba(${rgb},${op * 0.5})`} />
            })}
          </svg>
        )}

        {/* Broom brush trail (yellow while sweeping, grey when passive) + swept marks */}
        {isBroomMode && (
          <svg className="absolute pointer-events-none" style={{ left: 0, top: 0, width: '100%', height: '100%', zIndex: 30, overflow: 'visible' }}>
            {(() => {
              const tieGeoById = new Map<string, TieGeometry>()
              for (const { ties } of allTieHandles()) for (const g of ties) tieGeoById.set(g.id, g)
              return broomMarks.map(t => {
                const hl = 'rgba(251,191,36,0.35)'
                const hlStroke = 'rgba(251,191,36,0.9)'
                if (t.kind === 'tie') {
                  const geo = tieGeoById.get(t.tieId)
                  if (!geo) return null
                  return <path key={t.key} d={slurArcPath(geo)} fill="none" stroke="rgba(251,191,36,0.85)" strokeWidth={9} strokeLinecap="round" />
                }
                if (t.kind === 'keySig') {
                  return <rect key={t.key} x={t.x - 30 + BROOM_KEY_SIG_DX} y={t.y - 26 + BROOM_KEY_SIG_DY} width={60} height={52} rx={5} fill={hl} stroke={hlStroke} strokeWidth={1.5} />
                }
                if (t.kind === 'timeSig') {
                  return <rect key={t.key} x={t.x - 16} y={t.y - 26 + BROOM_TIME_SIG_DY} width={32} height={52} rx={5} fill={hl} stroke={hlStroke} strokeWidth={1.5} />
                }
                if (t.kind === 'tempo') {
                  return <rect key={t.key} x={t.x - 30} y={t.y - 10 + BROOM_TEMPO_DY} width={60} height={20} rx={4} fill={hl} stroke={hlStroke} strokeWidth={1.5} />
                }
                if (t.kind === 'annotation') {
                  return <rect key={t.key} x={t.x} y={t.y} width={t.w} height={t.h} rx={4} fill={hl} stroke={hlStroke} strokeWidth={1.5} />
                }
                return <circle key={t.key} cx={t.x} cy={t.y} r={9} fill={hl} stroke={hlStroke} strokeWidth={1.5} />
              })
            })()}
            {broomTrail.map((p, i) => {
              const age = (performance.now() - p.born) / TRAIL_MS
              const op = Math.max(0, 1 - age)
              const r = 2 + op * 7
              const rgb = p.pressed ? '251,191,36' : '148,163,184'
              return <circle key={`${p.born}-${i}`} cx={p.x} cy={p.y} r={r} fill={`rgba(${rgb},${op * 0.5})`} />
            })}
          </svg>
        )}

        {/* Insert-mode gap marker (hover preview + locked position) */}
        {isInsertMode && (insertSession ?? insertHover) && (() => {
          const s = (insertSession ?? insertHover)!
          const topY = s.stave === 'treble' ? TREBLE_TOP_Y : BASS_TOP_Y
          return (
            <div
              className="absolute pointer-events-none select-none font-bold leading-none"
              style={{
                left: s.anchorX - 7,
                top: topY - 20,
                color: insertSession ? 'rgba(139,92,246,1)' : 'rgba(139,92,246,0.6)',
                fontSize: 18,
                zIndex: 22,
              }}
            >
              ⌄
              {isTranscribePlaceMode && (
                <span className="absolute left-5 top-0.5 whitespace-nowrap rounded bg-violet-600 px-1.5 py-0.5 text-[10px] font-medium text-white">
                  Insert here
                </span>
              )}
            </div>
          )
        })()}
      </div>
      </div>

      {/* Empty-track invitation — fades in and gently bobs in the white space to the
          right of the staff lines. Anchored to the card's right edge. */}
      {isEmptyTrack && layout && (
        <div
          data-print-hide
          className="empty-track-hint absolute pointer-events-none select-none flex flex-col items-end gap-2.5 text-right"
          style={{
            right: 32,
            top: CARD_PAD_Y + (TREBLE_TOP_Y + BASS_BOTTOM_Y) / 2,
            zIndex: 12,
          }}
        >
          <div
            className="flex items-center gap-3 rounded-full px-6 py-3.5 backdrop-blur-sm"
            style={{
              background: 'rgba(140,92,255,0.08)',
              border: '1px solid rgba(140,92,255,0.22)',
              boxShadow: '0 6px 28px -6px rgba(140,92,255,0.35)',
            }}
          >
            <span className="text-2xl" style={{ color: 'var(--primary)' }}>♪</span>
            <span className="text-lg font-medium" style={{ color: 'var(--primary)' }}>
              Hover and click
            </span>
            <span className="text-sm opacity-60" style={{ color: 'var(--primary)' }}>or press</span>
            <kbd
              className="rounded-md px-2 py-1 text-sm font-semibold leading-none"
              style={{ background: 'rgba(140,92,255,0.15)', color: 'var(--primary)', border: '1px solid rgba(140,92,255,0.3)' }}
            >
              ⏎
            </kbd>
            <span className="text-lg font-medium" style={{ color: 'var(--primary)' }}>
              to place a note
            </span>
          </div>
          <div className="flex items-center gap-2 text-sm opacity-70" style={{ color: 'var(--primary)' }}>
            <span>use</span>
            {['←', '↑', '↓', '→'].map(k => (
              <kbd
                key={k}
                className="rounded px-1.5 py-1 text-xs font-semibold leading-none"
                style={{ background: 'rgba(140,92,255,0.12)', border: '1px solid rgba(140,92,255,0.25)' }}
              >
                {k}
              </kbd>
            ))}
            <span>to move around</span>
          </div>
        </div>
      )}
    </div>

      {!pageMode && (
        <StaffVScrollbar offset={vOffset} min={vMin} max={vMax} viewHeight={vViewHeight} setOffset={setVOffset} />
      )}

      {/* Scratch staff for the locked insertion point. Lives outside the
          horizontally-scrolling card so it can flow up into the page instead of
          being clipped by the card's top edge; it tracks horizontal scroll via scrollLeft. */}
      {isInsertMode && insertSession && (() => {
        const part = insertSession.stave === 'treble' ? treblePart : bassPart
        const measure = part.measures[insertSession.measureIndex]
        if (!measure) return null
        const topY = insertSession.stave === 'treble' ? TREBLE_TOP_Y : BASS_TOP_Y
        return (
          <InsertStaff
            left={CARD_PAD_X - 4 + insertSession.anchorX - scrollLeft}
            top={CARD_PAD_Y + topY - 96 - 16 - vOffset}
            capacity={measureRemainingBeats(measure, effectiveTimeSigAt(part.measures, insertSession.measureIndex, timeSig))}
            timeSig={timeSig}
            keySig={keySig}
            clef={insertSession.stave === 'treble' ? 'treble' : 'bass'}
            selectedDuration={selectedDuration}
            selectedAccidental={selectedAccidental}
            selectedArticulation={selectedArticulation}
            isDotted={isDotted}
            isRest={isRest}
            onCommit={commitInsert}
            onCancel={() => { setInsertSession(null); onInsertComplete?.() }}
            onPlaceFailed={onPlaceFailed}
          />
        )
      })()}
    </div>
  )
}
