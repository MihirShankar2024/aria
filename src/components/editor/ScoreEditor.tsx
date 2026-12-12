import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { Minus, Plus } from 'lucide-react'
import { useScore } from '../../hooks/useScore'
import { usePlayback } from '../../hooks/usePlayback'
import { useScrollSync } from '../../hooks/useScrollSync'
import { usePlaybackScroll } from '../../hooks/usePlaybackScroll'
import { hasSoundingContent } from '../../lib/playback/schedule'
import { StaffCanvas } from './StaffCanvas'
import { GrandStaffCanvas } from './GrandStaffCanvas'
import { DurationToolbar } from './DurationToolbar'
import type { TupletSpec } from './PolyrhythmPicker'
import type { CatalogEntry } from '../../lib/annotations/catalog'
import { PartsSidebar, type PartTone } from './PartsSidebar'
import { AiPromptBox } from '../ai-panel/AiPromptBox'
import { ReviewBar } from '../ai-panel/ReviewBar'
import { useAiAgent } from '../../hooks/useAiAgent'
import { groupParts, partsOf, computeTrackReviewPlan, computeGlobalChangeChips, type PartGroup } from '../../lib/review/reviewDiff'
import type { AiSelection } from '../../lib/ai/serializeForAi'
import { AddInstrumentButton } from './AddInstrumentButton'
import { RemoveTrackDialog, MeasuresDialog } from './TrackDialogs'
import { FileMenu } from './FileMenu'
import { ExportDialog } from './ExportDialog'
import { TranscribeButton } from '../transcription/TranscribeButton'
import { TranscriptionDialog } from '../transcription/TranscriptionDialog'
import { planRippleInsert, type RippleRefusal } from '../../lib/transcription/ripple'
import type { BeatEvent } from '../../lib/transcription/types'
import { loadPrintFonts, printWhenReady, setPrintPageSize } from '../../lib/export/print'
import { engraveScore, type PrintPage } from '../../lib/export/engrave'
import { PrintDocument } from './PrintDocument'
import { exportScore } from '../../lib/export'
import { PAGE_SIZES, pageContentWidth, type PageSizeId } from '../../lib/export/pageSize'
import { PlaybackBar } from '../playback/PlaybackBar'
import { PlaybackComet } from '../playback/PlaybackComet'
import { buildSystemLayout, sliceStaffSpec, headCenterOffset, EDITOR_SYSTEM_X0, type MeasureRange, type StaffSpec, type SystemLayout } from '../../lib/vexflow/renderer'
import { paginate } from '../../lib/vexflow/pagination'
import { buildStaffSpecs, staffGroupsFor } from '../../lib/vexflow/staffSpecs'
import { deriveBeatAnchors, surfaceFromLayout } from '../../lib/annotations/beatAnchor'
import { normalizeMeasureRests } from '../../lib/rests'
import { effectiveTimeSigAt } from '../../lib/beats'
import { effectiveKeySig } from '../../lib/accidentals'
import { transposeChromatic, diatonicStep } from '../../lib/transposition/transpose'
import { selKey, selectionByEvent, moveSelectedPitches, deleteSelectedPitches, parseSelKey, sameSelection, type SelectionDrag } from './noteSelection'
import { setClipboard } from './clipboard'
import type { PendingRest } from './useDeleteTrail'
import type { Part, Duration, Accidental, ArticulationType, NoteEvent, Tie, Annotation, VoiceNumber, Score, Measure, KeySig, TimeSig } from '../../types/score'
import { scoreReducer } from '../../state/scoreReducer'
import type { CursorHandoff, CursorRelay } from './cursorRelay'
import type { TieSpan, TieSpanRelay } from './tieSpan'

const EMPTY_TIES: Tie[] = []
const EMPTY_ANNOTATIONS: Annotation[] = []
const EMPTY_PREVIEW_IDS: Set<string> = new Set()

// Horizontal room a page consumes inside the score pane: the page's own px-4 plus the staff
// card's px-4 nested within it. Subtracted from the pane width to get the engravable width.
const PAGE_INSET_X = 64

/**
 * Ids that are NEW or CHANGED between the live score and a preview score built by folding the AI's
 * staged actions. Used to paint exactly those glyphs purple. Two kinds of key:
 *   - Real element ids (notes, ties, annotations) — an id absent from the live score, or whose
 *     serialized content differs, counts as a preview id. Covers articulations/accidentals/dots
 *     too, since those serialize into the note JSON.
 *   - Synthetic marker keys for score-level marks that have no glyph id: `tempo:<measureNumber>`,
 *     `keysig:<measureId>`, `timesig:<measureId>`. Emitted when the mark's EFFECTIVE value at that
 *     measure differs between live and preview, so staged tempo/key/time edits also preview violet.
 */
function computePreviewIds(live: Score, preview: Score): Set<string> {
  const ids = new Set<string>()
  const liveJson = new Map<string, string>()
  const index = (parts: Part[], into: Map<string, string>) => {
    for (const part of parts) {
      for (const m of part.measures) for (const n of m.notes) into.set(n.id, JSON.stringify(n))
      for (const t of part.ties ?? []) into.set(t.id, JSON.stringify(t))
      for (const a of part.annotations ?? []) into.set(a.id, JSON.stringify(a))
    }
  }
  index(live.parts, liveJson)
  const previewIndex = new Map<string, string>()
  index(preview.parts, previewIndex)
  for (const [id, json] of previewIndex) {
    if (liveJson.get(id) !== json) ids.add(id)
  }

  // Tempo shows at measure 1 (global tempo) plus every measure carrying a tempoChange entry.
  if (live.tempo !== preview.tempo) ids.add('tempo:1')
  const tempoMap = (s: Score) => new Map(s.tempoChanges.map(tc => [tc.measureNumber, tc.tempo]))
  const liveTempo = tempoMap(live), prevTempo = tempoMap(preview)
  for (const n of new Set([...liveTempo.keys(), ...prevTempo.keys()])) {
    if (liveTempo.get(n) !== prevTempo.get(n)) ids.add(`tempo:${n}`)
  }

  // Key/time sig: compare the effective value at each measure (matched by id across the live and
  // preview copies of the same part) so both a global change and a per-measure override light up
  // exactly the measures whose drawn signature actually differs.
  const livePartById = new Map(live.parts.map(p => [p.id, p]))
  for (const pp of preview.parts) {
    const lp = livePartById.get(pp.id)
    if (!lp) continue
    const liveIdxById = new Map(lp.measures.map((m, i) => [m.id, i]))
    pp.measures.forEach((m, pIdx) => {
      const lIdx = liveIdxById.get(m.id)
      if (lIdx === undefined) return   // brand-new measure — its notes already carry the preview id
      const pk = effectiveKeySig(pp.measures, pIdx, preview.globalKeySig)
      const lk = effectiveKeySig(lp.measures, lIdx, live.globalKeySig)
      if (pk.fifths !== lk.fifths || pk.mode !== lk.mode) ids.add(`keysig:${m.id}`)
      const pt = effectiveTimeSigAt(pp.measures, pIdx, preview.globalTimeSig)
      const lt = effectiveTimeSigAt(lp.measures, lIdx, live.globalTimeSig)
      if (pt.beats !== lt.beats || pt.beatType !== lt.beatType) ids.add(`timesig:${m.id}`)
    })
  }
  return ids
}

export function ScoreEditor() {
  const { score, dispatch, dispatchBatch, undo, redo } = useScore()
  const ai = useAiAgent(dispatchBatch)
  // Latest keyboard cursor reported by a single-staff canvas, so the AI can resolve "here". Ref to
  // avoid re-rendering on cursor moves.
  const aiCursorRef = useRef<{ partId: string; measureNumber: number; eventId?: string } | null>(null)
  // The seek domain is derived by usePlaybackScroll (it owns the timeline), which is set up further
  // down — so the transport reaches it through this stable indirection.
  const getHomeSecRef = useRef<() => number>(() => 0)
  const getHomeSec = useCallback(() => getHomeSecRef.current(), [])
  const {
    status, cursorVersion, play, pause, seek, reset, getPositionSec, beginScrub, scrubTo, endScrub,
  } = usePlayback({ getHomeSec })

  const [selectedDuration, setSelectedDuration] = useState<Duration>('quarter')
  const [isDotted, setIsDotted] = useState(false)
  const [isRest, setIsRest] = useState(false)
  const [activeVoice, setActiveVoice] = useState<VoiceNumber>(1)
  const [selectedAccidental, setSelectedAccidental] = useState<Accidental>(null)
  const [selectedArticulation, setSelectedArticulation] = useState<ArticulationType | null>(null)
  const [isTieMode, setIsTieMode] = useState(false)
  const [isFillMode, setIsFillMode] = useState(false)
  const [isDeleteMode, setIsDeleteMode] = useState(false)
  const [isBroomMode, setIsBroomMode] = useState(false)
  const [isInsertMode, setIsInsertMode] = useState(false)
  const [isSelectMode, setIsSelectMode] = useState(false)
  const [isSharpshooterMode, setIsSharpshooterMode] = useState(false)
  // Polyrhythm entry: when armed, placed notes flow into a reserved tuplet of `tupletSpec`.
  // The ratio persists as the last-used so re-arming reuses it.
  const [tupletEntry, setTupletEntry] = useState(false)
  // `played` notes in the space of `inSpaceOf` notes of `baseDuration` — stated explicitly, not derived.
  const [tupletSpec, setTupletSpec] = useState<TupletSpec>({ played: 3, inSpaceOf: 2, baseDuration: 'eighth' })
  // Annotations entry: when armed with `selectedAnnotation`, clicking the score spawns that mark.
  const [annotationEntry, setAnnotationEntry] = useState(false)
  const [selectedAnnotation, setSelectedAnnotation] = useState<CatalogEntry | null>(null)
  // The text annotation that just spawned and should mount in edit mode (focused).
  const [editingAnnotationId, setEditingAnnotationId] = useState<string | null>(null)
  // Keyboard placement: after placing a note, advance the cursor to the next beat (true,
  // default) or stay on the note just placed (false).
  const [advanceOnPlace, setAdvanceOnPlace] = useState(false)
  // Notation display mode: when true, each part is shown in its written/transposed key
  // (concert pitch is still the stored source of truth). Session-only, defaults on.
  const [transposedView, setTransposedView] = useState(true)
  // Layout mode: false (default) is the endless right-scrolling system; true wraps the score onto
  // pages, each holding one full stack of instruments. Session-only.
  const [pageView, setPageView] = useState(false)
  // Page view draws one canvas per system, so a keyboard cursor stepping onto the next line moves
  // between canvases: the one pending handoff, adopted by the canvas that draws its bar.
  const [cursorHandoff, setCursorHandoff] = useState<CursorHandoff | null>(null)
  const cursorRelay = useMemo<CursorRelay>(() => ({
    pending: cursorHandoff,
    send: setCursorHandoff,
    accept: h => setCursorHandoff(cur => (cur === h ? null : cur)),
  }), [cursorHandoff])
  const changePageView = (on: boolean) => {
    setPageView(on)
    // An unadopted handoff must not be picked up by a later page-view session.
    setCursorHandoff(null)
  }
  // Same story for a tie/slur drag that leaves the line it started on: its start, held until the
  // button is released (see tieSpan.tsx).
  const [tieSpan, setTieSpan] = useState<TieSpan | null>(null)
  const tieSpanRelay = useMemo<TieSpanRelay>(() => ({
    span: tieSpan,
    begin: setTieSpan,
    aim: target => setTieSpan(cur =>
      !cur || (cur.target?.forward === target.forward && cur.target?.locked === target.locked) ? cur : { ...cur, target }),
    end: () => setTieSpan(null),
  }), [tieSpan])
  // Released anywhere: the drag is over. A canvas that takes the release commits first — React's
  // root listener runs before this window one.
  const tieSpanning = tieSpan !== null
  useEffect(() => {
    if (!tieSpanning) return
    const up = () => setTieSpan(null)
    window.addEventListener('mouseup', up)
    return () => window.removeEventListener('mouseup', up)
  }, [tieSpanning])
  // Usable page width, measured from the score pane. 0 until the first layout effect runs.
  const [pageWidth, setPageWidth] = useState(0)
  // Paper size for page mode. 'fit' keeps the fluid, pane-width behaviour; a real size pins the
  // engraved width. Only printing ever pinned it, and printing now engraves its own pages, so page
  // mode stays fluid — the pinned-size path is kept for when page mode gets its own paper picker.
  const [pageSize] = useState<PageSizeId>('fit')
  const [exportOpen, setExportOpen] = useState(false)
  // Paper for PDF export. Separate from `pageSize` so exporting never changes the editor's view.
  const [printPaper, setPrintPaper] = useState<'letter' | 'a4'>('letter')
  // The engraved pages while the print dialog is open; null otherwise.
  const [printPages, setPrintPages] = useState<PrintPage[] | null>(null)
  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(new Set())
  // Cross-track rubber band. Owned here (in client coords) and tracked at the window level so a
  // single drag can span multiple track canvases and survive the pointer crossing between them.
  // Each canvas reports the hits inside the box keyed by a source id; we union them live.
  const [selectionDrag, setSelectionDrag] = useState<SelectionDrag | null>(null)
  const selectionDragRef = useRef<SelectionDrag | null>(null)
  selectionDragRef.current = selectionDrag
  const selContribRef = useRef<Map<string, Set<string>>>(new Map())
  const handleSelectDragStart = useCallback((clientX: number, clientY: number) => {
    selContribRef.current = new Map()
    setSelectionDrag({ sx: clientX, sy: clientY, cx: clientX, cy: clientY })
  }, [])
  const handleSelectContribute = useCallback((sourceId: string, keys: Set<string>) => {
    selContribRef.current.set(sourceId, keys)
    const union = new Set<string>()
    for (const set of selContribRef.current.values()) for (const k of set) union.add(k)
    // Bail out when nothing actually changed. A canvas re-contributes whenever its `layout`
    // object changes identity, so an unconditional setState here closes a feedback loop
    // (contribute → re-render → new layout → contribute → ...) that React kills with
    // "Maximum update depth exceeded".
    setSelectedNoteIds(prev => (sameSelection(prev, union) ? prev : union))
  }, [])
  const isDragging = selectionDrag !== null
  useEffect(() => {
    if (!isDragging) return
    const onMove = (e: MouseEvent) => setSelectionDrag(d => (d ? { ...d, cx: e.clientX, cy: e.clientY } : d))
    const onUp = (e: MouseEvent) => {
      const d = selectionDragRef.current
      setSelectionDrag(null)
      // A tiny box = a click on empty staff: clear the selection across all tracks. Otherwise
      // the union built by handleSelectContribute during the drag is the final selection.
      if (d && Math.abs(e.clientX - d.sx) < 3 && Math.abs(e.clientY - d.sy) < 3) setSelectedNoteIds(new Set())
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
  }, [isDragging])
  // Per-part playback volume (gain 0–1, default 1 = unity). A mixer setting, kept out of
  // score state so dragging a slider doesn't churn the undo history.
  const [volumes, setVolumes] = useState<Record<string, number>>({})
  // Transient toast (e.g. "Copied"). `id` retriggers the fade-in on repeated copies.
  const [toast, setToast] = useState<{ msg: string; id: number } | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const showToast = useCallback((msg: string) => {
    setToast({ msg, id: Date.now() })
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), 1600)
  }, [])
  const showToastRef = useRef(showToast)
  showToastRef.current = showToast
  const [pendingRests, setPendingRests] = useState<PendingRest[] | null>(null)
  // Track-header dialogs: confirm before removing a track; prompt for measure count.
  const [removeTarget, setRemoveTarget] = useState<{ partId: string; name: string } | null>(null)
  const [addMeasuresOpen, setAddMeasuresOpen] = useState(false)
  const scrollSync = useScrollSync()
  // Transcription: the popup, then Insert-style placement of the approved melody. The dialog stays
  // mounted (its key resets it after a successful insert); cancelling placement reopens it on the
  // approved notes (`transcribeRestore`).
  const [transcribeOpen, setTranscribeOpen] = useState(false)
  const [transcribeKey, setTranscribeKey] = useState(0)
  const [transcribePlacing, setTranscribePlacing] = useState<BeatEvent[] | null>(null)
  const [transcribeRestore, setTranscribeRestore] = useState<BeatEvent[] | null>(null)
  const [aiPanelOpen, setAiPanelOpen] = useState(false)
  const [transcribeInstrument, setTranscribeInstrument] = useState('piano')

  // Optimistic preview: fold the AI's staged (unaccepted) actions onto a throwaway copy of the
  // score. While a review is pending this is the "AI version" — rendered as gold track clones
  // next to the untouched originals. Nothing touches the live score until approve.
  const previewScore = useMemo<Score | null>(
    () => (ai.previewActions ? ai.previewActions.reduce(scoreReducer, score) : null),
    [ai.previewActions, score],
  )
  const reviewActive = previewScore !== null
  // Which version the transport plays while a review is pending (ReviewBar toggle).
  const [reviewPlaybackTarget, setReviewPlaybackTarget] = useState<'original' | 'ai'>('ai')
  const playbackScore = reviewActive && reviewPlaybackTarget === 'ai' ? previewScore : score
  // Selection carries composite per-notehead keys; playback and the seek domain work in event ids,
  // so collapse them once here (a partial chord selection scopes to the whole event).
  const selectedEventIds = useMemo(
    () => (selectedNoteIds.size > 0 ? new Set([...selectedNoteIds].map(k => parseSelKey(k).id)) : undefined),
    [selectedNoteIds],
  )
  // One system-wide layout for the whole score: a shared stave width AND a shared note-start per
  // measure index, so barlines and noteheads both align vertically across every staff (standard
  // system engraving). During review, live and preview parts are laid out together so a track's
  // original and clone stay measure-for-measure comparable.
  //
  // The specs must describe what is actually DRAWN, which means display space: `StaffCanvas`
  // renders `transposeKeySigForDisplay(keySig, instrument)`, so a Bb trumpet in a sharp key draws a
  // wider signature than a concert-pitch flute. The measured note-start offset is only right if this
  // pass sees the same signature — hence `transposedView` in the deps, and each part taking its OWN
  // source score's globals rather than a single conflated one.
  const staffSpecs = useMemo(() => {
    const specsFor = (src: Score): StaffSpec[] => buildStaffSpecs(src, transposedView)
    return previewScore ? [...specsFor(score), ...specsFor(previewScore)] : specsFor(score)
  }, [score, previewScore, transposedView])

  // Scroll mode's layout: the whole piece as one endless system.
  const systemLayout = useMemo(() => buildSystemLayout(staffSpecs), [staffSpecs])

  // Hand-placed marks made before beat anchors existed only know their px offset in the scroll
  // layout. Derive their beat anchors from it, so page mode (and print) place them on the right
  // beat. Scroll mode is unaffected: a derived anchor resolves back to exactly the stored px.
  const derivedAnnotations = useMemo(() => {
    const out = new Map<string, Annotation[]>()
    const head = headCenterOffset()
    for (const group of staffGroupsFor(score, transposedView)) {
      for (const st of group.staves) {
        const anns = st.part.annotations
        if (!anns?.length) continue
        out.set(st.part.id, deriveBeatAnchors(anns, surfaceFromLayout(st.spec.measures, 0, systemLayout, EDITOR_SYSTEM_X0, head)))
      }
    }
    return out
  }, [score, transposedView, systemLayout])
  const anchoredAnnotations = (part: Part, source: Score): Annotation[] =>
    (source === score ? derivedAnnotations.get(part.id) : undefined) ?? part.annotations ?? EMPTY_ANNOTATIONS

  // Page mode's layout: the same specs broken into page-width systems, each justified to the page.
  // Null in scroll mode, and while the page width is still unmeasured on the first paint.
  // A chosen paper size overrides the measured width: the same score must break onto the same
  // systems regardless of how wide the window happens to be, or a PDF is not reproducible.
  const fixedWidth = pageContentWidth(pageSize)
  const engravedWidth = fixedWidth === null ? pageWidth : Math.max(0, fixedWidth - PAGE_INSET_X)
  const pages = useMemo(
    () => (pageView && engravedWidth > 0 ? paginate(staffSpecs, engravedWidth) : null),
    [pageView, engravedWidth, staffSpecs],
  )

  // Printing engraves the score afresh at print size (see lib/export/engrave) and mounts those pages
  // only for the duration of the print dialog; the editor's own view is never touched. Fonts load
  // first because the engraver measures instrument names with them.
  const printScore = useCallback(async () => {
    await loadPrintFonts()
    setPrintPageSize(PAGE_SIZES[printPaper].cssSize)
    setPrintPages(engraveScore(score, { pageSize: printPaper, transposed: transposedView }))
    printWhenReady(() => setPrintPages(null))
  }, [score, printPaper, transposedView])
  // The keydown handler is registered once, so it reaches the current printScore through a ref
  // rather than closing over a stale one.
  const printScoreRef = useRef<() => void>(() => {})
  useEffect(() => { printScoreRef.current = printScore }, [printScore])

  const {
    getPlaybackVisual, timeAtContentX, revealCursor, getHomeSec: getHomeSecImpl, getDomainEndSec,
  } = usePlaybackScroll({ scrollSync, score: playbackScore, system: systemLayout, pages, status, getPositionSec, selectedEventIds })
  useEffect(() => { getHomeSecRef.current = getHomeSecImpl }, [getHomeSecImpl])
  const mainRef = useRef<HTMLElement>(null)

  // Page mode is fluid: the engraved width follows the score pane, so measures re-flow when the
  // window resizes or the sidebar opens. The pane's CONTENT box is the starting point; the page's
  // own padding and the staff card's padding sit inside it and must come off the top.
  useEffect(() => {
    const el = mainRef.current
    // A pinned paper size makes the pane width irrelevant, so skip the observer entirely.
    if (!el || !pageView || pageSize !== 'fit') return
    const observer = new ResizeObserver(([entry]) => {
      setPageWidth(Math.max(0, entry.contentRect.width - PAGE_INSET_X))
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [pageView, pageSize])

  // The cursor must stay inside the seek domain: editing the score or changing the selection can
  // move (or shrink) it out from under a parked cursor.
  useEffect(() => {
    if (status === 'playing') return
    const pos = getPositionSec()
    const home = getHomeSecImpl()
    if (pos < home || pos > getDomainEndSec()) seek(home)
  }, [playbackScore, selectedEventIds, status, getPositionSec, getHomeSecImpl, getDomainEndSec, seek])

  // Entering/leaving review: reset the transport (a paused playhead would RESUME the previously
  // built schedule — possibly the other version), default to auditioning the AI version, and clear
  // the selection (it may reference ids that only exist on one side of the diff).
  useEffect(() => {
    setReviewPlaybackTarget('ai')
    setSelectedNoteIds(new Set())
    reset()
  }, [reviewActive, reset])

  const volumesRef = useRef(volumes)
  volumesRef.current = volumes

  const handlePlay = useCallback((sc: typeof score) => {
    // Keep the cursor in view when starting from a spot the user has since scrolled away from.
    revealCursor(getPositionSec())
    play(sc, selectedEventIds, volumesRef.current)
  }, [play, selectedEventIds, revealCursor, getPositionSec])

  // Space toggles playback exactly like the transport button. Ref-backed because the keydown
  // handler is subscribed once and would otherwise close over a stale status/score.
  const togglePlaybackRef = useRef<() => void>(() => {})
  togglePlaybackRef.current = () => {
    if (status === 'playing') pause()
    else handlePlay(playbackScore)
  }

  // Committing a comet click/drag: land the cursor and keep it on screen.
  const handleScrubEnd = useCallback((sec: number) => {
    endScrub(sec)
    revealCursor(sec)
  }, [endScrub, revealCursor])

  const handleReset = useCallback(() => {
    reset()
    revealCursor(getHomeSecImpl())
  }, [reset, revealCursor, getHomeSecImpl])

  // Cursor position isn't React state (it moves every frame), so re-read it on each discrete jump.
  const atStart = useMemo(
    () => getPositionSec() <= getHomeSecImpl() + 1e-6,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cursorVersion is the change signal
    [cursorVersion, selectedEventIds, playbackScore, status, getPositionSec, getHomeSecImpl],
  )

  // Accidentals are note-only — choosing one means the user intends a note, so drop
  // out of rest mode. (Dots stay valid for rests, so they don't toggle rest off.)
  const handleAccidentalChange = (a: Accidental) => {
    setSelectedAccidental(a)
    if (a !== null) setIsRest(false)
  }

  // Refs so the (rarely re-subscribed) keydown handler reads current values.
  const pendingRef = useRef<PendingRest[] | null>(null)
  pendingRef.current = pendingRests
  const scoreRef = useRef(score)
  scoreRef.current = score
  const isSelectModeRef = useRef(isSelectMode)
  isSelectModeRef.current = isSelectMode
  const selectedNoteIdsRef = useRef(selectedNoteIds)
  selectedNoteIdsRef.current = selectedNoteIds
  const transcribeOpenRef = useRef(transcribeOpen)
  transcribeOpenRef.current = transcribeOpen
  const transcribePlacingRef = useRef(transcribePlacing)
  transcribePlacingRef.current = transcribePlacing

  // Drag-move of a selection: shift every selected notehead diatonically across ALL parts (not
  // just the dragged staff), mirroring how Arrow-key nudges move the whole cross-track selection.
  // `deltaSteps` is the snapped staff-position delta (down = positive); dragging down lowers pitch.
  const moveSelectionDiatonic = useCallback((deltaSteps: number, keys: string[]) => {
    if (deltaSteps === 0 || keys.length === 0) return
    const sc = scoreRef.current
    const byEvent = selectionByEvent(new Set(keys))
    const edits: { partId: string; measureId: string; notes: NoteEvent[] }[] = []
    const newKeys: string[] = []
    for (const part of sc.parts) {
      for (const measure of part.measures) {
        if (!measure.notes.some(n => byEvent.has(n.id))) continue
        const res = moveSelectedPitches(measure.notes, byEvent, p => diatonicStep(p, -deltaSteps))
        edits.push({ partId: part.id, measureId: measure.id, notes: res.notes })
        newKeys.push(...res.newKeys)
      }
    }
    if (edits.length) {
      dispatch({ type: 'APPLY_MEASURE_NOTES', edits })
      setSelectedNoteIds(new Set(newKeys))
    }
  }, [dispatch])

  // Live drag-move preview, broadcast from whichever canvas grabbed a notehead so EVERY track
  // with selected heads shows them shifting (optimistic UI), matching the cross-track commit.
  const [moveDragPreview, setMoveDragPreview] = useState<{ keys: Set<string>; steps: number } | null>(null)
  const handleMoveDragActive = useCallback((keys: Set<string> | null, steps: number) => {
    setMoveDragPreview(keys && keys.size > 0 ? { keys, steps } : null)
  }, [])

  // Remove the red in-place rests and let following notes shift left.
  const collapsePending = () => {
    const pend = pendingRef.current
    if (!pend) return
    const sc = scoreRef.current
    const edits: { partId: string; measureId: string; notes: typeof sc.parts[0]['measures'][0]['notes'] }[] = []
    for (const { partId, measureId, restIds } of pend) {
      const part = sc.parts.find(p => p.id === partId)
      const mIdx = part?.measures.findIndex(m => m.id === measureId) ?? -1
      const measure = mIdx >= 0 ? part!.measures[mIdx] : undefined
      if (!part || !measure) continue
      const remove = new Set(restIds)
      const notes = normalizeMeasureRests(measure.notes.filter(n => !remove.has(n.id)), effectiveTimeSigAt(part.measures, mIdx, sc.globalTimeSig), measure.id)
      edits.push({ partId, measureId, notes })
    }
    setPendingRests(null)
    if (edits.length) dispatch({ type: 'APPLY_MEASURE_NOTES', edits })
  }

  // The red "pending rests" state persists across multiple delete strokes and is
  // cleared only when the delete tool is toggled off (effect below) or collapsed.
  useEffect(() => {
    if (!isDeleteMode) setPendingRests(null)
  }, [isDeleteMode])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      // The transcription popup edits its own throwaway score and owns the keyboard while open.
      if (transcribeOpenRef.current) return
      // File shortcuts. Each preventDefault()s so the browser's own Save/Print doesn't run instead:
      // its print would capture the current layout rather than the paginated one.
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        // Saving is async now (audio export shares the path); a failure here is reported by the
        // export dialog's own error line, so the shortcut only needs to not reject unhandled.
        void exportScore(scoreRef.current, 'aria').catch(() => setExportOpen(true))
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'e') {
        e.preventDefault()
        setExportOpen(true)
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault()
        printScoreRef.current()
        return
      }
      // Undo / redo
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        e.shiftKey ? redo() : undo()
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        redo()
        return
      }
      // Copy selected noteheads to the shared clipboard. Paste (Cmd+V) is handled by the
      // staff canvas the cursor is in, since that's where the insertion point lives.
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
        const sel = selectedNoteIdsRef.current
        if (sel.size === 0) return
        e.preventDefault()
        const byEvent = selectionByEvent(sel)
        const events: NoteEvent[] = []
        for (const part of scoreRef.current.parts) {
          for (const measure of part.measures) {
            for (const ev of measure.notes) {
              const s = byEvent.get(ev.id)
              if (!s) continue
              // Whole rest, or a fully-selected note → copy as-is; a partially-selected
              // chord → copy only the selected pitches.
              if (ev.type === 'rest' || s === 'all') { events.push(ev); continue }
              const pitches = ev.pitches.filter((_, i) => s.has(i))
              if (pitches.length) events.push({ ...ev, pitches })
            }
          }
        }
        if (events.length) {
          setClipboard(events)
          const n = events.length
          showToastRef.current(`Copied ${n} ${n === 1 ? 'note' : 'notes'}`)
        }
        // Drop back to note-entry mode so the cursor (and its ghost-note preview) is live
        // and Cmd+V has somewhere to paste — otherwise paste looks broken in select mode.
        setIsSelectMode(false)
        setSelectedNoteIds(new Set())
        return
      }
      // Cut: copy selected notes to clipboard, delete them, then exit select mode.
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'x') {
        const sel = selectedNoteIdsRef.current
        if (sel.size === 0) return
        e.preventDefault()
        const byEvent = selectionByEvent(sel)
        const events: NoteEvent[] = []
        for (const part of scoreRef.current.parts) {
          for (const measure of part.measures) {
            for (const ev of measure.notes) {
              const s = byEvent.get(ev.id)
              if (!s) continue
              if (ev.type === 'rest' || s === 'all') { events.push(ev); continue }
              const pitches = ev.pitches.filter((_, i) => s.has(i))
              if (pitches.length) events.push({ ...ev, pitches })
            }
          }
        }
        if (events.length) {
          setClipboard(events)
          const n = events.length
          showToastRef.current(`Cut and copied ${n} ${n === 1 ? 'note' : 'notes'}`)
          // Delete the selected notes from the score.
          const edits: { partId: string; measureId: string; notes: NoteEvent[] }[] = []
          for (const part of scoreRef.current.parts) {
            for (let mIdx = 0; mIdx < part.measures.length; mIdx++) {
              const measure = part.measures[mIdx]
              if (!measure.notes.some(n => byEvent.has(n.id))) continue
              const notes = normalizeMeasureRests(deleteSelectedPitches(measure.notes, byEvent), effectiveTimeSigAt(part.measures, mIdx, scoreRef.current.globalTimeSig), measure.id)
              edits.push({ partId: part.id, measureId: measure.id, notes })
            }
          }
          if (edits.length) dispatch({ type: 'APPLY_MEASURE_NOTES', edits })
        }
        setIsSelectMode(false)
        setSelectedNoteIds(new Set())
        return
      }
      // Select all: turn on select mode and select every notehead (and rest) in the score.
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        const keys = new Set<string>()
        for (const part of scoreRef.current.parts) {
          for (const measure of part.measures) {
            for (const ev of measure.notes) {
              if (ev.type === 'rest') { keys.add(selKey(ev.id)); continue }
              ev.pitches.forEach((_, i) => keys.add(selKey(ev.id, i)))
            }
          }
        }
        setIsSelectMode(true)
        setSelectedNoteIds(keys)
        return
      }
      if (e.metaKey || e.ctrlKey) return
      // Tab toggles Sharpshooter mode. Shift+Tab keeps quick collapse for pending rests.
      if (e.key === 'Tab') {
        e.preventDefault()
        if (e.shiftKey) {
          if (pendingRef.current) collapsePending()
          return
        }
        enterSharpshooterMode(prev => !prev)
        return
      }
      switch (e.key) {
        case 'w': setSelectedDuration('whole'); break
        case 'h': setSelectedDuration('half'); break
        case 'q': setSelectedDuration('quarter'); break
        case 'e': case '8': setSelectedDuration('eighth'); break
        case 'x': case '1': case '6': setSelectedDuration('sixteenth'); break
        case 'd': setIsDotted(prev => !prev); break
        case 'r':
          setIsRest(prev => !prev)
          break
        case ' ':
          e.preventDefault()
          togglePlaybackRef.current()
          break
        case 'f': setSelectedAccidental(prev => { const next = prev === 'flat' ? null : 'flat'; if (next) setIsRest(false); return next }); break
        case '#': setSelectedAccidental(prev => { const next = prev === 'sharp' ? null : 'sharp'; if (next) setIsRest(false); return next }); break
        case 's': enterSelectMode(prev => !prev); break
        case 'n': setSelectedAccidental(prev => { const next = prev === 'natural' ? null : 'natural'; if (next) setIsRest(false); return next }); break
        // Articulation shortcuts. Each toggles the sticky articulation mode (set, or clear if
        // already selected). Fermata applies to rests too, so these never force note mode.
        case '.': setSelectedArticulation(prev => prev === 'staccato' ? null : 'staccato'); break
        case '-': case '_': setSelectedArticulation(prev => prev === 'tenuto' ? null : 'tenuto'); break
        case '~': setSelectedArticulation(prev => prev === 'fermata' ? null : 'fermata'); break
        case '>': setSelectedArticulation(prev => prev === 'accent' ? null : 'accent'); break
        case '^': setSelectedArticulation(prev => prev === 'marcato' ? null : 'marcato'); break
        case 'v': setActiveVoice(prev => (prev === 1 ? 2 : 1)); break
        case 't': enterTieMode(prev => !prev); break
        case 'b': enterBroomMode(prev => !prev); break
        case 'i': enterInsertMode(prev => !prev); break
        case 'p': enterTupletEntry(prev => !prev); break
        case '+': case '=': toggleAnnotationModeRef.current(); break
        case 'ArrowUp':
        case 'ArrowDown': {
          // In select mode, arrows nudge the selected notes chromatically
          // (±1 half step, Shift = ±1 octave). Otherwise leave arrows to the
          // staff's keyboard cursor.
          if (!isSelectModeRef.current || selectedNoteIdsRef.current.size === 0) break
          e.preventDefault()
          const semis = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 12 : 1)
          const sc = scoreRef.current
          const byEvent = selectionByEvent(selectedNoteIdsRef.current)
          const edits: { partId: string; measureId: string; notes: NoteEvent[] }[] = []
          const newKeys: string[] = []
          for (const part of sc.parts) {
            for (const measure of part.measures) {
              if (!measure.notes.some(n => byEvent.has(n.id))) continue
              const res = moveSelectedPitches(measure.notes, byEvent, p => transposeChromatic(p, semis))
              edits.push({ partId: part.id, measureId: measure.id, notes: res.notes })
              newKeys.push(...res.newKeys)
            }
          }
          if (edits.length) {
            dispatch({ type: 'APPLY_MEASURE_NOTES', edits })
            setSelectedNoteIds(new Set(newKeys))  // re-key after sort so heads stay selected
          }
          break
        }
        case 'Escape':
          if (transcribePlacingRef.current && !isSelectModeRef.current) {
            // Back to the popup with the approved notes.
            setTranscribeRestore(transcribePlacingRef.current)
            setTranscribePlacing(null)
            setTranscribeOpen(true)
          } else if (isSelectModeRef.current) {
            if (selectedNoteIdsRef.current.size > 0) setSelectedNoteIds(new Set())
            else enterSelectMode(false)
          } else {
            // Exit any active tool mode (tie / fill / delete / broom / insert / sharpshooter).
            setIsTieMode(false)
            setIsFillMode(false)
            setIsDeleteMode(false)
            setIsBroomMode(false)
            setIsInsertMode(false)
            setIsSharpshooterMode(false)
          }
          break
        case 'Backspace':
        case 'Delete':
          e.preventDefault()
          if (isSelectModeRef.current && selectedNoteIdsRef.current.size > 0) {
            // Delete using current score ref to avoid stale closure
            const sc = scoreRef.current
            const byEvent = selectionByEvent(selectedNoteIdsRef.current)
            const edits: { partId: string; measureId: string; notes: NoteEvent[] }[] = []
            for (const part of sc.parts) {
              for (let mIdx = 0; mIdx < part.measures.length; mIdx++) {
                const measure = part.measures[mIdx]
                if (!measure.notes.some(n => byEvent.has(n.id))) continue
                // Remove selected noteheads (emptied chords drop out), then shift the rest
                // left (no in-place rests), like collapsePending.
                const notes = normalizeMeasureRests(deleteSelectedPitches(measure.notes, byEvent), effectiveTimeSigAt(part.measures, mIdx, sc.globalTimeSig), measure.id)
                edits.push({ partId: part.id, measureId: measure.id, notes })
              }
            }
            if (edits.length) dispatch({ type: 'APPLY_MEASURE_NOTES', edits })
            setSelectedNoteIds(new Set())
            break
          }
          enterDeleteMode(prev => !prev)
          break
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [undo, redo])

  const handleNotePlaced = () => {
    setIsDotted(false)
    setSelectedAccidental(null)
  }

  const enterTieMode = (next: boolean | ((p: boolean) => boolean)) => {
    setIsTieMode(prev => {
      const v = typeof next === 'function' ? next(prev) : next
      if (v) { setIsFillMode(false); setIsDeleteMode(false); setIsBroomMode(false); setIsInsertMode(false); setIsSelectMode(false); setIsSharpshooterMode(false); setTupletEntry(false); setAnnotationEntry(false); setSelectedNoteIds(new Set()) }
      return v
    })
  }
  const enterFillMode = (next: boolean | ((p: boolean) => boolean)) => {
    setIsFillMode(prev => {
      const v = typeof next === 'function' ? next(prev) : next
      if (v) { setIsTieMode(false); setIsDeleteMode(false); setIsBroomMode(false); setIsInsertMode(false); setIsSelectMode(false); setIsSharpshooterMode(false); setTupletEntry(false); setAnnotationEntry(false); setSelectedNoteIds(new Set()) }
      return v
    })
  }
  const enterDeleteMode = (next: boolean | ((p: boolean) => boolean)) => {
    setIsDeleteMode(prev => {
      const v = typeof next === 'function' ? next(prev) : next
      if (v) { setIsTieMode(false); setIsFillMode(false); setIsBroomMode(false); setIsInsertMode(false); setIsSelectMode(false); setIsSharpshooterMode(false); setTupletEntry(false); setAnnotationEntry(false); setSelectedNoteIds(new Set()) }
      return v
    })
  }
  const enterBroomMode = (next: boolean | ((p: boolean) => boolean)) => {
    setIsBroomMode(prev => {
      const v = typeof next === 'function' ? next(prev) : next
      if (v) { setIsTieMode(false); setIsFillMode(false); setIsDeleteMode(false); setIsInsertMode(false); setIsSelectMode(false); setIsSharpshooterMode(false); setTupletEntry(false); setAnnotationEntry(false); setSelectedNoteIds(new Set()) }
      return v
    })
  }
  const enterInsertMode = (next: boolean | ((p: boolean) => boolean)) => {
    setIsInsertMode(prev => {
      const v = typeof next === 'function' ? next(prev) : next
      if (v) { setIsTieMode(false); setIsFillMode(false); setIsDeleteMode(false); setIsBroomMode(false); setIsSelectMode(false); setIsSharpshooterMode(false); setTupletEntry(false); setAnnotationEntry(false); setSelectedNoteIds(new Set()) }
      return v
    })
  }
  const enterSelectMode = (next: boolean | ((p: boolean) => boolean)) => {
    setIsSelectMode(prev => {
      const v = typeof next === 'function' ? next(prev) : next
      if (v) { setIsTieMode(false); setIsFillMode(false); setIsDeleteMode(false); setIsBroomMode(false); setIsInsertMode(false); setIsSharpshooterMode(false); setTupletEntry(false); setAnnotationEntry(false) }
      if (!v) setSelectedNoteIds(new Set())
      return v
    })
  }
  const enterSharpshooterMode = (next: boolean | ((p: boolean) => boolean)) => {
    setIsSharpshooterMode(prev => {
      const v = typeof next === 'function' ? next(prev) : next
      if (v) { setIsTieMode(false); setIsFillMode(false); setIsDeleteMode(false); setIsBroomMode(false); setIsInsertMode(false); setIsSelectMode(false); setTupletEntry(false); setAnnotationEntry(false); setSelectedNoteIds(new Set()) }
      return v
    })
  }
  // Arming polyrhythm entry clears the exclusive tool modes so placement resumes.
  const enterTupletEntry = (next: boolean | ((p: boolean) => boolean)) => {
    setTupletEntry(prev => {
      const v = typeof next === 'function' ? next(prev) : next
      if (v) { setIsTieMode(false); setIsFillMode(false); setIsDeleteMode(false); setIsBroomMode(false); setIsInsertMode(false); setIsSelectMode(false); setIsSharpshooterMode(false); setAnnotationEntry(false); setSelectedNoteIds(new Set()) }
      return v
    })
  }
  // Arming the Annotations tool clears the other exclusive modes; the next score click spawns
  // `selectedAnnotation`. Clearing it also drops the armed entry so the dock toggle stays in sync.
  const enterAnnotationEntry = (next: boolean | ((p: boolean) => boolean)) => {
    setAnnotationEntry(prev => {
      const v = typeof next === 'function' ? next(prev) : next
      if (v) { setIsTieMode(false); setIsFillMode(false); setIsDeleteMode(false); setIsBroomMode(false); setIsInsertMode(false); setIsSelectMode(false); setIsSharpshooterMode(false); setTupletEntry(false); setSelectedNoteIds(new Set()) }
      return v
    })
  }
  const handleAnnotationPick = (entry: CatalogEntry) => {
    setSelectedAnnotation(entry)
    enterAnnotationEntry(true)
  }
  // Bulk-place measure-number boxes on the top part: one on every `every`-th measure starting
  // at measure `start`. Each box anchors to its measure near the left edge, above the staff, so
  // it renders that measure's number.
  const handleAddMeasureNumbers = (every: number, start: number) => {
    const part = score.parts[0]
    if (!part) return
    let added = 0
    for (const measure of part.measures) {
      if (measure.number < start) continue
      if ((measure.number - start) % every !== 0) continue
      dispatch({
        type: 'ADD_ANNOTATION',
        partId: part.id,
        annotation: { id: crypto.randomUUID(), kind: 'measureNumber', anchor: { measureId: measure.id, dx: 6, dy: -30 } },
      })
      added++
    }
    showToast(added ? `Added ${added} measure ${added === 1 ? 'number' : 'numbers'}` : 'No measures matched')
  }
  // Clicking the bare + toggle (no panel pick) re-arms the last-used mark; with none chosen
  // yet this session, prompt the user to pick one from the panel instead of arming nothing.
  const handleAnnotationToggle = (next: boolean) => {
    if (next && !selectedAnnotation) {
      showToast('Pick an annotation from the panel first')
      return
    }
    enterAnnotationEntry(next)
  }
  // The "+" key flips the Annotations tool (mirrors the dock toggle). Ref-backed so the keydown
  // handler — created once with [undo, redo] deps — always sees the current state.
  const toggleAnnotationMode = () => handleAnnotationToggle(!annotationEntry)
  const toggleAnnotationModeRef = useRef(toggleAnnotationMode)
  toggleAnnotationModeRef.current = toggleAnnotationMode
  const deleteSelectedNotes = () => {
    if (selectedNoteIds.size === 0) return
    const byEvent = selectionByEvent(selectedNoteIds)
    const edits: { partId: string; measureId: string; notes: NoteEvent[] }[] = []
    for (const part of score.parts) {
      for (let mIdx = 0; mIdx < part.measures.length; mIdx++) {
        const measure = part.measures[mIdx]
        if (!measure.notes.some(n => byEvent.has(n.id))) continue
        // Remove selected noteheads (emptied chords drop out) and shift the rest left.
        const notes = normalizeMeasureRests(deleteSelectedPitches(measure.notes, byEvent), effectiveTimeSigAt(part.measures, mIdx, score.globalTimeSig), measure.id)
        edits.push({ partId: part.id, measureId: measure.id, notes })
      }
    }
    if (edits.length) dispatch({ type: 'APPLY_MEASURE_NOTES', edits })
    setSelectedNoteIds(new Set())
  }

  // Group the selected events into a tuplet. Requires ≥2 events within a single measure;
  // the reducer enforces same-voice + contiguity and silently no-ops otherwise.
  const makeSelectedTuplet = (played: number, inSpaceOf: number) => {
    const ids = new Set(selectionByEvent(selectedNoteIds).keys())
    if (ids.size < 2) return
    for (const part of score.parts) {
      for (const measure of part.measures) {
        const inMeasure = measure.notes.filter(n => ids.has(n.id))
        if (inMeasure.length === 0) continue
        if (inMeasure.length !== ids.size) return // selection spans measures — bail
        dispatch({ type: 'CREATE_TUPLET', partId: part.id, measureId: measure.id, memberIds: inMeasure.map(n => n.id), played, inSpaceOf })
        setSelectedNoteIds(new Set())
        return
      }
    }
  }

  const handleTieComplete = () => setIsTieMode(false)
  const handleFillComplete = () => setIsFillMode(false)
  const handleInsertComplete = () => setIsInsertMode(false)

  // Placement yields to any other tool: picking one up suspends it, and Transcribe resumes it.
  const anyToolMode = isTieMode || isFillMode || isDeleteMode || isBroomMode || isInsertMode || isSelectMode || isSharpshooterMode || tupletEntry || annotationEntry
  const placingActive = transcribePlacing !== null && !anyToolMode

  const openTranscribe = () => {
    if (status === 'playing') pause()
    if (transcribePlacing) { setTranscribeRestore(transcribePlacing); setTranscribePlacing(null) }
    else if (!transcribeRestore) setTranscribeInstrument(defaultTranscribeInstrument(score, selectedNoteIds, aiCursorRef.current?.partId))
    setTranscribeOpen(true)
  }
  const approveTranscription = (events: BeatEvent[]) => {
    // Placement is a tool mode of its own: clear the others so clicks only pick a gap.
    setIsTieMode(false); setIsFillMode(false); setIsDeleteMode(false); setIsBroomMode(false)
    setIsInsertMode(false); setIsSelectMode(false); setIsSharpshooterMode(false)
    setTupletEntry(false); setAnnotationEntry(false); setSelectedNoteIds(new Set())
    setTranscribeOpen(false)
    setTranscribePlacing(events)
  }
  const cancelTranscribePlacing = () => {
    setTranscribeRestore(transcribePlacing)
    setTranscribePlacing(null)
    setTranscribeOpen(true)
  }
  const handleTranscribePlace = (partId: string, measureIndex: number, gapIndex: number) => {
    const events = transcribePlacingRef.current
    if (!events) return
    const plan = planRippleInsert({ score: scoreRef.current, partId, measureIndex, gapIndex, events, seed: `tx${Date.now().toString(36)}` })
    if (!plan.ok) { showToastRef.current(RIPPLE_REFUSAL_MESSAGES[plan.reason]); return }
    dispatchBatch(plan.actions)   // one undo step
    setTranscribePlacing(null)
    setTranscribeRestore(null)
    setTranscribeKey(k => k + 1)  // fresh popup next time
    showToastRef.current(`Inserted ${events.length} note${events.length === 1 ? '' : 's'}`)
  }

  // Accumulate pending red rests across strokes; a re-touched measure's entry is
  // replaced (its rests were re-IDed), other measures are kept.
  const handleRestsCommitted = (pending: PendingRest[]) => {
    setPendingRests(prev => {
      const byKey = new Map<string, PendingRest>()
      for (const p of prev ?? []) byKey.set(`${p.partId}|${p.measureId}`, p)
      for (const p of pending) byKey.set(`${p.partId}|${p.measureId}`, p)
      const arr = [...byKey.values()].filter(p => p.restIds.length > 0)
      return arr.length ? arr : null
    })
  }

  const pendingRestIdSet = useMemo(
    () => new Set(pendingRests?.flatMap(p => p.restIds) ?? []),
    [pendingRests],
  )

  // `previewIds` marks the new/changed glyphs so the renderer paints exactly those purple
  // inside the gold clones. Approve dispatches the staged actions for real (→ black); discard
  // clears the staged turns and the review view collapses back to the live score.
  const previewIds = useMemo(
    () => (previewScore ? computePreviewIds(score, previewScore) : EMPTY_PREVIEW_IDS),
    [score, previewScore],
  )
  const displayScore = previewScore ?? score

  // Review layout: live vs preview tracks categorized (gold clones / gold additions / red
  // deletions), plus chips summarizing non-track changes for the ReviewBar.
  const reviewPlan = useMemo(
    () => (previewScore ? computeTrackReviewPlan(score, previewScore) : null),
    [score, previewScore],
  )
  const globalChips = useMemo(
    () => (previewScore ? computeGlobalChangeChips(score, previewScore) : []),
    [score, previewScore],
  )

  const groups = groupParts(score.parts)
  const measureCount = Math.max(1, ...score.parts.map(p => p.measures.length))

  // Page mode re-slices every part per system during render. Memoized on the inputs those slices
  // derive from, so unrelated re-renders (a pointer move mid rubber-band drag) hand each canvas
  // the SAME measure array it already has instead of an equal-but-new one.
  const sliceCache = useMemo(
    () => new Map<string, { measures: Measure[]; keySig: KeySig; timeSig: TimeSig }>(),
    [score, previewScore, pages],
  )
  // Same discipline for the grand staff, which re-lays out on its *part objects* changing
  // identity — so the page-mode `{ ...part, measures }` spread must be cached too.
  const slicedPartCache = useMemo(
    () => new Map<string, Part>(),
    [score, previewScore, pages],
  )

  // The sidebar mirrors the staves during review — including the AI's not-yet-approved additions,
  // tinted to match their gold/red staff. Without this a track the AI added shows on the score but
  // is missing from the instruments list until approve.
  const sidebar = useMemo(() => {
    if (!reviewPlan) return { parts: score.parts, tones: undefined }
    const parts: Part[] = []
    const tones: Record<string, PartTone> = {}
    for (const entry of reviewPlan) {
      const group = entry.kind === 'modified' ? entry.original : entry.group
      for (const p of partsOf(group)) {
        parts.push(p)
        if (entry.kind === 'added') tones[p.id] = 'gold'
        if (entry.kind === 'removed') tones[p.id] = 'red'
      }
    }
    return { parts, tones }
  }, [reviewPlan, score.parts])

  const commonCanvasProps = {
    dispatch,
    previewIds,
    // All staffs lock while a review is pending: manual edits would desync the staged actions
    // (computed against the pre-edit score). Clones/added/removed tracks are always readOnly.
    readOnly: reviewActive,
    selectedDuration,
    selectedAccidental,
    selectedArticulation,
    isDotted,
    isRest,
    activeVoice,
    isTieMode,
    isFillMode,
    isDeleteMode,
    isBroomMode,
    isInsertMode,
    isSelectMode,
    isSharpshooterMode,
    tupletEntry,
    tupletSpec,
    annotationEntry,
    selectedAnnotation,
    editingAnnotationId,
    // Called when a mark is placed (id to edit, or null). Disarms the tool so it behaves like
    // the accidental picker — one placement, then back to normal. `selectedAnnotation` is kept
    // as the "last used" so clicking the bare + toggle re-arms it. Also used by the layer to
    // toggle text editing (already disarmed by then, so the disarm is a harmless no-op).
    onAnnotationSpawned: (id: string | null) => {
      setEditingAnnotationId(id)
      setAnnotationEntry(false)
    },
    advanceOnPlace,
    transposedView,
    selectedNoteIds,
    onSelectionChange: setSelectedNoteIds,
    selectionDrag,
    onSelectDragStart: handleSelectDragStart,
    onSelectContribute: handleSelectContribute,
    onMoveSelectionSteps: moveSelectionDiatonic,
    moveDragKeys: moveDragPreview?.keys,
    moveDragSteps: moveDragPreview?.steps ?? 0,
    onMoveDragActive: handleMoveDragActive,
    // Read tempo from displayScore (not live score) so AI-staged SET_TEMPO / SET_MEASURE_TEMPO
    // edits preview instantly on the staff, same as notes/ties/glyphs. Falls back to live score
    // when nothing is staged (displayScore === score).
    initialTempo: displayScore.tempo,
    tempoChanges: displayScore.tempoChanges,
    systemLayout: systemLayout.measureCount ? systemLayout : undefined,
    scrollSync,
    pendingRestIds: pendingRestIdSet,
    onNotePlaced: handleNotePlaced,
    onTieComplete: handleTieComplete,
    onFillComplete: handleFillComplete,
    onInsertComplete: handleInsertComplete,
    isTranscribePlaceMode: placingActive,
    onTranscribePlace: handleTranscribePlace,
    onPlaceFailed: () => showToastRef.current('Doesn\'t fit in measure'),
    onPasteFailed: () => showToastRef.current('Not enough space'),
    onRestsCommitted: handleRestsCommitted,
  }

  return (
    <div className="relative min-h-screen text-white flex flex-col">
      {/* Bottom-right dock: Transcribe (sing/upload → notes) beside Ask Aria. Transcribe steps aside
          while the AI panel or an AI review is open, so it never collides with either. */}
      <div data-print-hide className="fixed bottom-5 right-5 z-50 flex items-end gap-2">
      {(placingActive || (!aiPanelOpen && !reviewActive)) && (
        <TranscribeButton
          placing={placingActive}
          onOpen={openTranscribe}
          onCancelPlacing={cancelTranscribePlacing}
        />
      )}
      {/* AI prompt box: native Score → Claude tool use → commands.* → staged diff → approve. */}
      <AiPromptBox
        onOpenChange={setAiPanelOpen}
        onSubmit={(prompt, deep, mode) => {
          const selection: AiSelection = {
            partIds: [...new Set(score.parts.filter(p => p.measures.some(m => m.notes.some(n => selectedNoteIds.has(n.id)))).map(p => p.id))],
            measureNumbers: [...new Set(score.parts.flatMap(p => p.measures.filter(m => m.notes.some(n => selectedNoteIds.has(n.id))).map(m => m.number)))],
            noteIds: [...selectedNoteIds],
            cursor: aiCursorRef.current ?? undefined,
          }
          // Stacked prompts extend the pending review: each new turn stages against the
          // AI-version score, so one Approve later applies everything in order.
          return ai.send(prompt, previewScore ?? score, selection, transposedView, deep, mode)
        }}
        turns={ai.turns}
        pending={ai.pending}
        error={ai.error}
        onAnswer={ai.answerQuestion}
        onCancel={ai.cancel}
        onClearChat={ai.clearChat}
      />
      </div>
      {/* Branch review: A/B playback toggle + the single approve/discard surface. */}
      {reviewActive && (
        <div data-print-hide className="contents">
        <ReviewBar
          chips={globalChips}
          target={reviewPlaybackTarget}
          // reset, not pause: play() on a paused transport resumes the already-built schedule,
          // which would keep sounding the version the toggle just switched away from.
          onTargetChange={t => { reset(); setReviewPlaybackTarget(t) }}
          onApprove={() => { reset(); ai.approveAll() }}
          onDiscard={() => { reset(); ai.discardAll() }}
          busy={ai.pending}
        />
        </div>
      )}
      {/* Cross-track rubber band: one box in client coords so it spans every staff seamlessly. */}
      {selectionDrag && (
        <div
          className="fixed pointer-events-none z-50"
          style={{
            left: Math.min(selectionDrag.sx, selectionDrag.cx),
            top: Math.min(selectionDrag.sy, selectionDrag.cy),
            width: Math.abs(selectionDrag.cx - selectionDrag.sx),
            height: Math.abs(selectionDrag.cy - selectionDrag.sy),
            background: 'rgba(139,92,246,0.08)',
            border: '1.5px dashed rgba(139,92,246,0.8)',
          }}
        />
      )}
      {/* Transient toast (copy confirmation, etc.) — floats at the top, fades in. */}
      {toast && (
        <div
          key={toast.id}
          className="fixed top-4 left-1/2 -translate-x-1/2 z-50 pointer-events-none animate-in fade-in slide-in-from-top-2 duration-200"
        >
          <div className="rounded-full bg-white/10 border border-white/15 px-4 py-1.5 text-xs font-medium text-white/90 backdrop-blur-md shadow-lg">
            {toast.msg}
          </div>
        </div>
      )}

      {/* Toolbar — floats at the top of the viewport over the score while scrolling. */}
      <div data-print-hide className="sticky top-0 z-30 px-6 py-3 border-b border-white/10 bg-black/40 backdrop-blur-md">
        <DurationToolbar
          selectedDuration={selectedDuration}
          onDurationChange={setSelectedDuration}
          isDotted={isDotted}
          onDottedChange={setIsDotted}
          isRest={isRest}
          onRestChange={setIsRest}
          tupletEntry={tupletEntry}
          onTupletEntryChange={enterTupletEntry}
          tupletSpec={tupletSpec}
          onTupletSpecChange={setTupletSpec}
          annotationEntry={annotationEntry}
          onAnnotationEntryChange={handleAnnotationToggle}
          onAnnotationPick={handleAnnotationPick}
          onAddMeasureNumbers={handleAddMeasureNumbers}
          activeVoice={activeVoice}
          onActiveVoiceChange={setActiveVoice}
          selectedAccidental={selectedAccidental}
          onAccidentalChange={handleAccidentalChange}
          selectedArticulation={selectedArticulation}
          onArticulationChange={setSelectedArticulation}
          isTieMode={isTieMode}
          onTieModeChange={enterTieMode}
          isFillMode={isFillMode}
          onFillModeChange={enterFillMode}
          isDeleteMode={isDeleteMode}
          onDeleteModeChange={enterDeleteMode}
          isBroomMode={isBroomMode}
          onBroomModeChange={enterBroomMode}
          isInsertMode={isInsertMode}
          onInsertModeChange={enterInsertMode}
          isSelectMode={isSelectMode}
          onSelectModeChange={enterSelectMode}
          isSharpshooterMode={isSharpshooterMode}
          onSharpshooterModeChange={enterSharpshooterMode}
          advanceOnPlace={advanceOnPlace}
          onAdvanceOnPlaceChange={setAdvanceOnPlace}
          transposedView={transposedView}
          onTransposedViewChange={setTransposedView}
          pageView={pageView}
          onPageViewChange={changePageView}
          selectedNoteCount={selectedNoteIds.size}
          onDeleteSelected={deleteSelectedNotes}
          onMakeTuplet={makeSelectedTuplet}
          hasPendingRests={!!pendingRests}
          onCollapseRests={collapsePending}
          globalTimeSig={score.globalTimeSig}
          globalKeySig={score.globalKeySig}
          initialTempo={score.tempo}
          measureCount={measureCount}
          dispatch={dispatch}
        />
      </div>

      {/* Body: sidebar + score */}
      <div className="flex flex-1 overflow-hidden">
        <div data-print-hide className="contents">
        <PartsSidebar
          parts={sidebar.parts}
          tones={sidebar.tones}
          readOnly={reviewActive}
          dispatch={dispatch}
          volumes={volumes}
          onVolumeChange={(partIds, v) => setVolumes(prev => {
            const next = { ...prev }
            for (const id of partIds) next[id] = v
            return next
          })}
        />
        </div>

        {/* Review opens the gaps between tracks so the comet's lane clears the diff bubbles. */}
        <main ref={mainRef} data-print-root className={`flex-1 px-6 pt-3 pb-8 overflow-y-auto ${reviewPlan ? 'space-y-6' : 'space-y-3'}`}>
          {(() => {
            // Renders one track group (header + staff). During review, `source` picks which
            // score's sigs/tempo the staff draws (live for originals, preview for clones and
            // additions), and `keySuffix` keeps a clone's React key distinct from its original.
            const renderGroup = (
              group: PartGroup,
              opts: {
                source: Score
                keySuffix?: string
                cardClassName?: string
                badge?: TrackBadge
                previewIds: Set<string>
                /** Diff clones mirror the layout: their label sits under the staff, not above it. */
                headerBelow?: boolean
                /** Page mode: draw only this system's measures, using this page's justified layout. */
                system?: { index: number; range: MeasureRange; layout: SystemLayout }
              },
            ) => {
              const canvasOverrides = {
                previewIds: opts.previewIds,
                cardClassName: opts.cardClassName,
                initialTempo: opts.source.tempo,
                tempoChanges: opts.source.tempoChanges,
                ...(opts.system
                  ? { systemLayout: opts.system.layout, pageMode: true, scrollSync: undefined, cursorRelay, tieSpanRelay }
                  : {}),
              }
              // Page mode hands each canvas a self-contained slice: its own measures, plus the
              // signatures in force where the system starts. `sliceStaffSpec` resolves that carry
              // (a key change three systems back still applies), which is why the canvases need no
              // notion of pages at all — they see a small score that begins at index 0.
              const slice = (part: Part) => {
                if (!opts.system) {
                  return { measures: part.measures, keySig: opts.source.globalKeySig, timeSig: opts.source.globalTimeSig }
                }
                // Cached (see `sliceCache`): the sliced arrays must keep their identity across
                // parent re-renders, or every page re-runs a full VexFlow layout on each pointer
                // move — and each new layout re-fires the canvases' selection contribution.
                const cacheKey = `${part.id}::${opts.keySuffix ?? ''}::${opts.system.index}`
                const cached = sliceCache.get(cacheKey)
                if (cached) return cached
                const s = sliceStaffSpec(
                  {
                    measures: part.measures,
                    keySig: opts.source.globalKeySig,
                    timeSig: opts.source.globalTimeSig,
                    clef: part.clef ?? 'treble',
                  },
                  opts.system.range,
                )
                const out = { measures: s.measures, keySig: s.keySig, timeSig: s.timeSig }
                sliceCache.set(cacheKey, out)
                return out
              }
              // Rubber-band contributions are keyed per canvas. In page mode the same part is drawn
              // once per system, so each canvas needs its own key — otherwise the later pages (which
              // see no hits) wipe out the hits from the page the user actually dragged over.
              const selectionSourceId = (partId: string) =>
                opts.system ? `${partId}::sys${opts.system.index}` : undefined
              // A part narrowed to this page's measures, with a stable identity (see above).
              const slicedPart = (part: Part, measures: Measure[]): Part => {
                const cacheKey = `${part.id}::${opts.keySuffix ?? ''}::${opts.system?.index ?? ''}`
                const cached = slicedPartCache.get(cacheKey)
                if (cached) return cached
                const out = { ...part, measures }
                slicedPartCache.set(cacheKey, out)
                return out
              }
              // Every page labels its own staves (a reader shouldn't have to scroll back to learn
              // which line is which), but the measures control belongs to the score, not the page —
              // so it shows once, on the first.
              const firstPage = !opts.system || opts.system.index === 0
              const headerProps = {
                badge: opts.badge,
                below: opts.headerBelow,
                onPage: !!opts.system,
                roomy: groups.length === 1,
                canRemove: !reviewActive && groups.length > 1 && firstPage,
                onAddMeasures: reviewActive || !firstPage ? undefined : () => setAddMeasuresOpen(true),
              }
              if (group.type === 'grand') {
                const header = (
                  <TrackHeader
                    name="Piano"
                    {...headerProps}
                    onRemove={() => setRemoveTarget({ partId: group.treble.id, name: 'Piano' })}
                  />
                )
                // Both staves of a grand staff are notationally linked, so one slice drives both.
                const treble = slice(group.treble)
                const bass = slice(group.bass)
                return (
                  <div
                    key={group.treble.id + (opts.keySuffix ?? '')}
                    data-diff-block={opts.headerBelow ? '' : undefined}
                  >
                    {!opts.headerBelow && header}
                    <GrandStaffCanvas
                      treblePart={opts.system ? slicedPart(group.treble, treble.measures) : group.treble}
                      bassPart={opts.system ? slicedPart(group.bass, bass.measures) : group.bass}
                      trebleAnnotations={anchoredAnnotations(group.treble, opts.source)}
                      bassAnnotations={anchoredAnnotations(group.bass, opts.source)}
                      fullTrebleMeasures={opts.system ? group.treble.measures : undefined}
                      fullBassMeasures={opts.system ? group.bass.measures : undefined}
                      measureOffset={opts.system?.range.start ?? 0}
                      timeSig={treble.timeSig}
                      keySig={treble.keySig}
                      {...commonCanvasProps}
                      {...canvasOverrides}
                      selectionSourceId={selectionSourceId(group.treble.id)}
                    />
                    {opts.headerBelow && header}
                  </div>
                )
              }
              const { part } = group
              const header = (
                <TrackHeader
                  name={part.name}
                  {...headerProps}
                  onRemove={() => setRemoveTarget({ partId: part.id, name: part.name })}
                />
              )
              const { measures, keySig, timeSig } = slice(part)
              return (
                <div
                  key={part.id + (opts.keySuffix ?? '')}
                  data-diff-block={opts.headerBelow ? '' : undefined}
                >
                  {!opts.headerBelow && header}
                  <StaffCanvas
                    partId={part.id}
                    instrument={part.instrument}
                    measures={measures}
                    fullMeasures={opts.system ? part.measures : undefined}
                    measureOffset={opts.system?.range.start ?? 0}
                    timeSig={timeSig}
                    keySig={keySig}
                    clef={part.clef}
                    ties={part.ties ?? EMPTY_TIES}
                    annotations={anchoredAnnotations(part, opts.source)}
                    {...commonCanvasProps}
                    {...canvasOverrides}
                    selectionSourceId={selectionSourceId(part.id)}
                    onCursorChange={(c) => { aiCursorRef.current = c }}
                  />
                  {opts.headerBelow && header}
                </div>
              )
            }

            // Page mode: one gray sheet per system, each holding the full instrument stack for the
            // measures that fit across it. Review keeps its scrolling side-by-side layout, where
            // comparing an original against its clone matters more than the page metaphor.
            if (pages && !reviewPlan) {
              return pages.map((sys, i) => (
                <div
                  key={`page-${i}`}
                  data-score-page=""
                  data-system-index={i}
                  className="rounded-2xl bg-neutral-200 px-4 py-3 shadow-lg shadow-black/20"
                  // A pinned paper size gives every sheet the same real width; 'fit' leaves it fluid.
                  style={fixedWidth === null ? undefined : { width: fixedWidth, marginInline: 'auto' }}
                >
                  {groups.map(group =>
                    renderGroup(group, {
                      source: score,
                      previewIds,
                      keySuffix: `::sys${i}`,
                      system: { index: i, range: sys, layout: sys.layout },
                    }),
                  )}
                </div>
              ))
            }

            if (!reviewPlan) {
              return groups.map(group => renderGroup(group, { source: score, previewIds }))
            }

            // Diff clones are ordinary staff cards, tinted — no extra wrapper, so they line up
            // with every other track.
            const goldCard = 'bg-amber-50 ring-1 ring-amber-400/50'
            const redCard = 'bg-red-50 ring-1 ring-red-500/40'
            return reviewPlan.map(entry => {
              switch (entry.kind) {
                case 'unchanged':
                  return renderGroup(entry.group, { source: score, previewIds: EMPTY_PREVIEW_IDS })
                case 'modified': {
                  const key = entry.original.type === 'grand' ? entry.original.treble.id : entry.original.part.id
                  return (
                    <div key={`${key}::pair`} className="rounded-xl ring-1 ring-violet-400/25 p-1.5 space-y-8">
                      {renderGroup(entry.original, {
                        source: score, previewIds: EMPTY_PREVIEW_IDS,
                        badge: { text: 'Original', tone: 'neutral' },
                      })}
                      {renderGroup(entry.clone, {
                        source: previewScore!, keySuffix: '::ai', previewIds, cardClassName: goldCard,
                        badge: { text: 'AI version — replace', tone: 'gold' },
                        headerBelow: true,
                      })}
                    </div>
                  )
                }
                case 'added':
                  return renderGroup(entry.group, {
                    source: previewScore!, keySuffix: '::ai', previewIds, cardClassName: goldCard,
                    badge: { text: 'AI version — add', tone: 'gold' },
                    headerBelow: true,
                  })
                case 'removed':
                  return renderGroup(entry.group, {
                    source: score, previewIds: EMPTY_PREVIEW_IDS, cardClassName: redCard,
                    badge: { text: 'AI change — delete', tone: 'red' },
                    headerBelow: true,
                  })
              }
            })
          })()}
        </main>
      </div>

      {/* The cursor exists as soon as there is anything to play — parked on the first note. */}
      {hasSoundingContent(playbackScore) && (
        <div data-print-hide className="contents">
        <PlaybackComet
          status={status}
          getPlaybackVisual={getPlaybackVisual}
          scrollSync={scrollSync}
          mainRef={mainRef}
          timeAtContentX={timeAtContentX}
          onScrubStart={beginScrub}
          onScrubMove={scrubTo}
          onScrubEnd={handleScrubEnd}
        />
        </div>
      )}

      {/* Playback bar + add instrument, grouped to fit within the left column width */}
      <footer data-print-hide className="sticky bottom-0 px-6 py-4 border-t border-white/10 bg-black/30 backdrop-blur-sm">
        <div className="w-fit flex items-center gap-2">
          <PlaybackBar
            score={playbackScore}
            status={status}
            onPlay={handlePlay}
            onPause={pause}
            onReset={handleReset}
            atStart={atStart}
          />
          <AddInstrumentButton dispatch={dispatch} />
          <FileMenu
            score={score}
            dispatch={dispatch}
            onExport={() => setExportOpen(true)}
            onPrint={printScore}
          />
        </div>
      </footer>

      <ExportDialog
        score={score}
        open={exportOpen}
        onOpenChange={setExportOpen}
        pageSize={printPaper}
        onPageSizeChange={size => { if (size !== 'fit') setPrintPaper(size) }}
        onPrint={printScore}
      />
      {printPages && <PrintDocument pages={printPages} />}

      <TranscriptionDialog
        key={transcribeKey}
        open={transcribeOpen}
        onOpenChange={open => { setTranscribeOpen(open); if (!open) setTranscribeRestore(null) }}
        score={score}
        defaultInstrument={transcribeInstrument}
        transposedView={transposedView}
        restoreEvents={transcribeRestore}
        onClearRestore={() => setTranscribeRestore(null)}
        onApprove={approveTranscription}
      />

      <RemoveTrackDialog
        trackName={removeTarget?.name ?? null}
        open={removeTarget !== null}
        onOpenChange={open => { if (!open) setRemoveTarget(null) }}
        onConfirm={() => { if (removeTarget) dispatch({ type: 'REMOVE_PART', partId: removeTarget.partId }) }}
      />
      <MeasuresDialog
        open={addMeasuresOpen}
        onOpenChange={setAddMeasuresOpen}
        measureCount={measureCount}
        onAppend={count => dispatch({ type: 'ADD_MEASURES', count, seed: crypto.randomUUID() })}
        onInsert={(count, at) => dispatch({ type: 'INSERT_MEASURES', count, at, seed: crypto.randomUUID() })}
        onRemove={(start, end) => dispatch({ type: 'REMOVE_MEASURES', start, end })}
      />
    </div>
  )
}

type TrackBadge = { text: string; tone: 'gold' | 'red' | 'neutral' }

const RIPPLE_REFUSAL_MESSAGES: Record<RippleRefusal, string> = {
  'two-voices': "Can't insert into bars with two voices yet",
  tuplet: "Can't insert before tuplets yet",
  'no-part': 'That staff no longer exists',
  'no-measure': 'That bar no longer exists',
  empty: 'Nothing to insert',
}

/** Transcribe for the part the user is working in: the selection's part, else the cursor's, else the first. */
function defaultTranscribeInstrument(score: Score, selected: Set<string>, cursorPartId?: string): string {
  const withSelection = score.parts.find(p => p.measures.some(m => m.notes.some(n => selected.has(n.id))))
  const part = withSelection ?? score.parts.find(p => p.id === cursorPartId) ?? score.parts[0]
  return part?.instrument ?? 'piano'
}

const BADGE_TONES: Record<TrackBadge['tone'], string> = {
  gold: 'text-amber-300 bg-amber-400/15 ring-1 ring-amber-400/30',
  red: 'text-red-300 bg-red-400/15 ring-1 ring-red-500/30',
  neutral: 'text-white/45 bg-white/5 ring-1 ring-white/15',
}

function TrackHeader({
  name,
  canRemove,
  onRemove,
  onAddMeasures,
  badge,
  below = false,
  onPage = false,
  roomy = false,
}: {
  name: string
  canRemove: boolean
  onRemove: () => void
  /** Omitted during AI review — measure structure is locked while a diff is pending. */
  onAddMeasures?: () => void
  /** Review-state pill ("Original" / "Will be added if approved" / …). */
  badge?: TrackBadge
  /** Rendered under its staff instead of above it (AI diff clones). */
  below?: boolean
  /** Sitting on a light page rather than the dark editor background — invert the palette. */
  onPage?: boolean
  /** Sole instrument: this row also carries the playback cursor, so it needs the height. */
  roomy?: boolean
}) {
  // Same header, two backgrounds: the dark editor pane and page mode's light gray sheet.
  const label = onPage ? 'text-neutral-500' : 'text-white/35'
  const chip = onPage
    ? 'border-neutral-400/60 text-neutral-500 hover:text-red-500 hover:border-red-400'
    : 'border-white/20 text-white/40 hover:text-red-400 hover:border-red-400/60'
  const action = onPage
    ? 'border-neutral-400/50 bg-neutral-300/40 text-neutral-600 hover:border-neutral-500 hover:bg-neutral-300/70 hover:text-neutral-800'
    : 'border-white/15 bg-white/5 text-white/55 hover:border-white/30 hover:bg-white/10 hover:text-white'
  return (
    <div
      data-track-header=""
      // A lone instrument has no gutter between staves, so the playback cursor rides this row
      // instead (see PlaybackComet). Give it the height to hold an 18px orb without crowding
      // the label; with more instruments the orb moves to a gutter and the row stays compact.
      className={`flex items-center gap-2 group ${below ? 'mt-2' : 'mb-2'} ${roomy ? 'min-h-7' : ''}`}
    >
      <p className={`text-[11px] ${label} font-medium tracking-widest uppercase`}>{name}</p>
      {badge && (
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider ${BADGE_TONES[badge.tone]}`}>
          {badge.text}
        </span>
      )}
      {canRemove && (
        <button
          onClick={onRemove}
          title="Remove instrument"
          className={`opacity-0 group-hover:opacity-100 flex items-center justify-center h-4 w-4 rounded-full border transition ${chip}`}
        >
          <Minus className="h-2.5 w-2.5" />
        </button>
      )}
      <div className="flex-1" />
      {onAddMeasures && (
      <button
        data-print-hide
        onClick={onAddMeasures}
        title="Add or remove measures"
        className={`flex items-center gap-1 rounded-md border px-2.5 py-1 text-[10px] font-medium uppercase tracking-wider transition ${action}`}
      >
        <span className="flex items-center -space-x-0.5">
          <Plus className="h-3 w-3" />
          <Minus className="h-3 w-3" />
        </span>
        Measures
      </button>
      )}
    </div>
  )
}
