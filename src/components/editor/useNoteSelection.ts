import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Score } from '../../types/score'
import type { ScoreAction } from '../../state/actions'
import { transposeChromatic, diatonicStep } from '../../lib/transposition/transpose'
import { setClipboard } from './clipboard'
import {
  allSelectionKeys,
  deleteSelectionEdits,
  moveSelectionEdits,
  sameSelection,
  selectedEvents,
  selectionByEvent,
  type SelectionDrag,
} from './noteSelection'

/**
 * The Select tool's state and score operations, shared by every editor that hosts it (the main
 * editor and the transcription review). Owns the per-notehead selection, the rubber band (in
 * client coords, tracked at the window level so one drag can span several staff canvases) and
 * the live drag-move preview. Operations read the latest score/selection through refs, so they
 * are safe to call from once-subscribed keydown handlers.
 */
export function useNoteSelection(score: Score, dispatch: (action: ScoreAction) => void) {
  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(new Set())
  const [selectionDrag, setSelectionDrag] = useState<SelectionDrag | null>(null)
  const scoreRef = useRef(score)
  const selectedRef = useRef(selectedNoteIds)
  const selectionDragRef = useRef<SelectionDrag | null>(null)
  useLayoutEffect(() => {
    scoreRef.current = score
    selectedRef.current = selectedNoteIds
    selectionDragRef.current = selectionDrag
  })
  const contribRef = useRef<Map<string, Set<string>>>(new Map())
  const onSelectDragStart = useCallback((clientX: number, clientY: number) => {
    contribRef.current = new Map()
    setSelectionDrag({ sx: clientX, sy: clientY, cx: clientX, cy: clientY })
  }, [])
  // Each canvas reports the hits inside the box keyed by a source id; union them live.
  const onSelectContribute = useCallback((sourceId: string, keys: Set<string>) => {
    contribRef.current.set(sourceId, keys)
    const union = new Set<string>()
    for (const set of contribRef.current.values()) for (const k of set) union.add(k)
    // A canvas re-contributes whenever its layout changes identity; storing an equal set
    // unconditionally would loop (contribute → render → new layout → contribute).
    setSelectedNoteIds(prev => (sameSelection(prev, union) ? prev : union))
  }, [])
  const isDragging = selectionDrag !== null
  useEffect(() => {
    if (!isDragging) return
    const onMove = (e: MouseEvent) => setSelectionDrag(d => (d ? { ...d, cx: e.clientX, cy: e.clientY } : d))
    const onUp = (e: MouseEvent) => {
      const d = selectionDragRef.current
      setSelectionDrag(null)
      // A tiny box is a click on empty staff: clear. Otherwise the contributed union stands.
      if (d && Math.abs(e.clientX - d.sx) < 3 && Math.abs(e.clientY - d.sy) < 3) setSelectedNoteIds(new Set())
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
  }, [isDragging])

  const clear = useCallback(() => setSelectedNoteIds(prev => (prev.size ? new Set() : prev)), [])

  const applyMove = useCallback((sel: Set<string>, fn: Parameters<typeof moveSelectionEdits>[2]) => {
    if (sel.size === 0) return
    const { edits, newKeys } = moveSelectionEdits(scoreRef.current, sel, fn)
    if (!edits.length) return
    dispatch({ type: 'APPLY_MEASURE_NOTES', edits })
    setSelectedNoteIds(new Set(newKeys))
  }, [dispatch])

  // Drag-move commit: `deltaSteps` is the snapped staff-position delta (down = positive).
  const moveSelectionDiatonic = useCallback((deltaSteps: number, keys: string[]) => {
    if (deltaSteps !== 0) applyMove(new Set(keys), p => diatonicStep(p, -deltaSteps))
  }, [applyMove])

  // Arrow-key nudge: ±1 half step (or ±12 for an octave).
  const transposeSelected = useCallback((semis: number) => {
    applyMove(selectedRef.current, p => transposeChromatic(p, semis))
  }, [applyMove])

  // Live drag-move preview, broadcast from whichever canvas grabbed a notehead so every staff
  // with selected heads shows them shifting together.
  const [moveDragPreview, setMoveDragPreview] = useState<{ keys: Set<string>; steps: number } | null>(null)
  const onMoveDragActive = useCallback((keys: Set<string> | null, steps: number) => {
    setMoveDragPreview(keys && keys.size > 0 ? { keys, steps } : null)
  }, [])

  const deleteSelected = useCallback(() => {
    const sel = selectedRef.current
    if (sel.size === 0) return
    const edits = deleteSelectionEdits(scoreRef.current, sel)
    if (edits.length) dispatch({ type: 'APPLY_MEASURE_NOTES', edits })
    setSelectedNoteIds(new Set())
  }, [dispatch])

  // Copy to the shared clipboard; returns how many events were copied (0 = nothing selected).
  const copySelected = useCallback(() => {
    const events = selectedEvents(scoreRef.current, selectedRef.current)
    if (events.length) setClipboard(events)
    return events.length
  }, [])

  const cutSelected = useCallback(() => {
    const n = copySelected()
    if (n) deleteSelected()
    return n
  }, [copySelected, deleteSelected])

  const getSelection = useCallback(() => selectedRef.current, [])
  const selectAll = useCallback(() => setSelectedNoteIds(allSelectionKeys(scoreRef.current)), [])

  // Group the selected events into a tuplet. Needs ≥2 events within one measure; the reducer
  // enforces same-voice + contiguity and silently no-ops otherwise.
  const makeTuplet = useCallback((played: number, inSpaceOf: number) => {
    const ids = new Set(selectionByEvent(selectedRef.current).keys())
    if (ids.size < 2) return
    for (const part of scoreRef.current.parts) {
      for (const measure of part.measures) {
        const inMeasure = measure.notes.filter(n => ids.has(n.id))
        if (inMeasure.length === 0) continue
        if (inMeasure.length !== ids.size) return
        dispatch({ type: 'CREATE_TUPLET', partId: part.id, measureId: measure.id, memberIds: inMeasure.map(n => n.id), played, inSpaceOf })
        setSelectedNoteIds(new Set())
        return
      }
    }
  }, [dispatch])

  return {
    selectedNoteIds,
    setSelectedNoteIds,
    getSelection,
    selectionDrag,
    clear,
    transposeSelected,
    deleteSelected,
    copySelected,
    cutSelected,
    selectAll,
    makeTuplet,
    /** Spread onto every StaffCanvas that takes part in the selection. */
    canvasProps: {
      selectedNoteIds,
      onSelectionChange: setSelectedNoteIds,
      selectionDrag,
      onSelectDragStart,
      onSelectContribute,
      onMoveSelectionSteps: moveSelectionDiatonic,
      moveDragKeys: moveDragPreview?.keys,
      moveDragSteps: moveDragPreview?.steps ?? 0,
      onMoveDragActive,
    },
  }
}
