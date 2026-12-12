import { useEffect, useRef, useState } from 'react'
import { Bold, Italic } from 'lucide-react'
import type { Annotation, TextAnnotationStyle } from '../../types/score'
import type { ScoreAction } from '../../state/actions'
import type { ResolvedPlacement } from '../../lib/annotations/placement'
import { buildLineShape, clampHairpinOpening, hairpinOpening } from '../../lib/annotations/lineShapes'
import { endAtFromX, manualLinePiece, manualX, type MarkSurface } from '../../lib/annotations/beatAnchor'
import { barGlyphBounds, barGlyphY, isBarGlyph, nearestBarIndex } from '../../lib/annotations/barGlyph'
import { STAVE_TOP_OFFSET } from '../../lib/vexflow/hitTest'

/** Which sharpshooter scale handle (if any) a glyph mark exposes, keyed by catalog symbolId. */
function glyphScaleMode(symbolId: string): 'vertical' | 'uniform' | null {
  if (symbolId === 'orn.arpeggio') return 'vertical'        // stretch the arpeggio's height
  if (symbolId === 'sym.repeatBegin' || symbolId === 'sym.repeatEnd') return 'uniform' // scale up repeat signs
  return null
}

interface AnnotationsLayerProps {
  partId: string
  annotations: Annotation[]
  /** Resolve a measure id to its current left-edge x (px). Returns null if the measure is gone. */
  measureX: (measureId: string) => number | null
  /** Resolve a measure id to its 1-based measure number (for measure-number boxes). */
  measureNumber: (measureId: string) => number | null
  /** Find the measure under an absolute x (its id + left-edge x), for re-anchoring a dragged
   *  measure-number box to whichever measure it lands in. */
  measureAtX: (x: number) => { measureId: string; measureX: number } | null
  /**
   * This canvas's measures as a mark surface: hand-placed marks resolve their x from their beat
   * anchor against it (so they stay on their beat in scroll mode, page mode and print), line marks
   * that cross the canvas edge draw just their piece, and drags record the new beat anchor.
   * Without it marks fall back to raw px from their measure's left edge.
   */
  surface?: MarkSurface
  /** Staff-top y the annotation dy offsets are measured from. */
  staveY: number
  /** Absolute (x,y) for AI/auto-placed marks (anchor.auto), resolved from note geometry. Marks not in
   *  this map use their stored dx/dy. */
  autoPlacements?: Map<string, ResolvedPlacement>
  isSharpshooterMode: boolean
  /** A mark being sized while it is placed (drag in progress): drawn faded, not interactive. */
  draft?: Annotation | null
  editingId: string | null
  setEditingId: (id: string | null) => void
  dispatch: (action: ScoreAction) => void
}

type DragKind = 'body' | 'start' | 'end' | 'scale' | 'opening'
interface DragState {
  id: string
  kind: DragKind
  startClientX: number
  startClientY: number
  baseDx: number
  baseDy: number
  baseEndDX: number
  baseEndDY: number
  baseScaleX: number
  baseScaleY: number
  scaleMode: 'vertical' | 'uniform' | null
  glyphFs: number
  /** Hairpin opening drag: the opening at press, and the unit normal the lip handle moves along. */
  baseOpening: number
  nx: number
  ny: number
}

const DRAFT_OPACITY = 0.45

const FONT_OPTIONS = ['serif', 'sans-serif', 'monospace']

/**
 * Overlay that renders and edits free-floating annotations for one part. Sits over the VexFlow
 * SVG (pointer-events: none) so placement clicks pass through; individual marks become
 * interactive only in sharpshooter mode (or while a text box is being edited). Marks resolve
 * their position from `measureX(anchor.measureId) + dx`, so they travel with their measure on
 * reflow. Dragging the body moves the anchor; line marks also expose start/end handles for the
 * stretch behaviour (reusing the same model as tie handles).
 */
export function AnnotationsLayer({
  partId, annotations, measureX, measureNumber, measureAtX, surface, staveY, autoPlacements, isSharpshooterMode, draft, editingId, setEditingId, dispatch,
}: AnnotationsLayerProps) {
  const topLineY = staveY + STAVE_TOP_OFFSET
  // Absolute placement of an auto mark (or null if it's manual / has no resolved geometry).
  const autoOf = (ann: Annotation): ResolvedPlacement | null =>
    (ann.anchor.auto && autoPlacements?.get(ann.id)) || null
  /**
   * Where a mark is drawn on this canvas, before any live drag offset; null if it is not here.
   * Line marks report their piece: `hasStart`/`hasEnd` say which ends (and handles) are on this
   * canvas, `segment` how the piece is cut at the canvas edge.
   */
  const geomOf = (ann: Annotation) => {
    const mx = measureX(ann.anchor.measureId)
    // Repeat signs always snap to their barline and the staff (auto-placed or not; see barGlyph).
    if (isBarGlyph(ann)) {
      const x = surface ? manualX(ann, surface) : mx === null ? undefined : mx + ann.anchor.dx
      if (x === undefined) return null
      const y = barGlyphY(ann, topLineY)
      return { x, y, x2: x, y2: y, hasStart: true, hasEnd: true, segment: undefined }
    }
    const auto = autoOf(ann)
    if (auto) {
      if (mx === null) return null
      return { x: auto.x, y: auto.y, x2: auto.x2 ?? auto.x, y2: auto.y2 ?? auto.y, hasStart: true, hasEnd: true, segment: undefined }
    }
    if (ann.kind === 'line') {
      if (surface) {
        const p = manualLinePiece(ann, surface, staveY)
        return p ? { x: p.x1, y: p.y1, x2: p.x2, y2: p.y2, hasStart: p.hasStart, hasEnd: p.hasEnd, segment: p.segment } : null
      }
      if (mx === null) return null
      return { x: mx + ann.anchor.dx, y: staveY + ann.anchor.dy, x2: mx + ann.endDX, y2: staveY + ann.endDY, hasStart: true, hasEnd: true, segment: undefined }
    }
    const x = surface ? manualX(ann, surface) : mx === null ? undefined : mx + ann.anchor.dx
    if (x === undefined) return null
    return { x, y: staveY + ann.anchor.dy, x2: x, y2: staveY + ann.anchor.dy, hasStart: true, hasEnd: true, segment: undefined }
  }
  const [drag, setDrag] = useState<DragState | null>(null)
  // Live cursor delta while dragging, applied on top of the base position for smooth feedback.
  const [delta, setDelta] = useState<{ dx: number; dy: number }>({ dx: 0, dy: 0 })

  /** A glyph's scale during a live scale-handle drag. */
  function liveScale(ann: Annotation & { kind: 'glyph' }): { sx: number; sy: number } {
    const fs = 30 * (ann.scale ?? 1)
    const d = delta.dy / (fs || 1)
    if (glyphScaleMode(ann.symbolId) === 'vertical') return { sx: ann.scaleX ?? 1, sy: Math.max(0.4, (ann.scaleY ?? 1) + d) }
    const u = Math.max(0.4, (ann.scaleY ?? 1) + d)
    return { sx: u, sy: u }
  }

  /** Measure id a repeat sign dropped at absolute x belongs to (nearest barline), or null. */
  function nearestBarFor(symbolId: string, x: number): string | null {
    if (!surface) return measureAtX(x)?.measureId ?? null
    return surface.idAt(nearestBarIndex(symbolId, x, surface)) ?? surface.idAt(surface.measureAtX(x)) ?? null
  }

  useEffect(() => {
    if (!drag) return
    const onMove = (e: PointerEvent) => {
      setDelta({ dx: e.clientX - drag.startClientX, dy: e.clientY - drag.startClientY })
    }
    const onUp = (e: PointerEvent) => {
      const dx = e.clientX - drag.startClientX
      const dy = e.clientY - drag.startClientY
      const ann = annotations.find(a => a.id === drag.id)
      // Beat anchors for the released position, measured on this canvas's layout.
      const atOf = (mId: string, absX: number) => {
        const gi = surface?.indexOf(mId)
        return surface && gi !== undefined ? surface.atX(gi, absX) : undefined
      }
      const endAtOf = (mId: string, absX: number) => {
        const gi = surface?.indexOf(mId)
        return surface && gi !== undefined ? endAtFromX(surface, gi, absX) : undefined
      }
      const mx0 = ann ? measureX(ann.anchor.measureId) ?? 0 : 0
      if (ann) {
        if (drag.kind === 'opening' && ann.kind === 'line') {
          dispatch({ type: 'SET_HAIRPIN_OPENING', partId, id: drag.id, opening: clampHairpinOpening(drag.baseOpening + 2 * (dx * drag.nx + dy * drag.ny)) })
        } else if (drag.kind === 'body' && isBarGlyph(ann)) {
          // A repeat sign moves to the barline nearest where it is dropped: a begin repeat to the
          // bar starting there, an end repeat to the bar ending there.
          const target = nearestBarFor(ann.symbolId, mx0 + drag.baseDx + dx)
          if (target) dispatch({ type: 'MOVE_ANNOTATION', partId, id: drag.id, anchor: { measureId: target, dx: 0, dy: ann.anchor.dy } })
        } else if (drag.kind === 'scale' && ann.kind === 'glyph') {
          const d = drag.glyphFs ? dy / drag.glyphFs : 0
          if (drag.scaleMode === 'vertical') {
            dispatch({ type: 'SCALE_ANNOTATION', partId, id: drag.id, scaleX: drag.baseScaleX, scaleY: Math.max(0.4, drag.baseScaleY + d) })
          } else {
            const u = Math.max(0.4, drag.baseScaleY + d)
            dispatch({ type: 'SCALE_ANNOTATION', partId, id: drag.id, scaleX: u, scaleY: u })
          }
        } else if (drag.kind === 'end' && ann.kind === 'line') {
          // Stretch: only the end endpoint moves.
          dispatch({ type: 'STRETCH_ANNOTATION', partId, id: drag.id, endDX: drag.baseEndDX + dx, endDY: drag.baseEndDY + dy, endAt: endAtOf(ann.anchor.measureId, mx0 + drag.baseEndDX + dx) })
        } else if (ann.kind === 'measureNumber') {
          // Re-anchor a measure-number box to whichever measure it lands over, so it always
          // shows that measure's number ("assess where they are horizontally"). dx is rebased
          // onto the new measure's left edge.
          const mx = measureX(ann.anchor.measureId)
          const absX = (mx ?? 0) + drag.baseDx + dx
          const target = measureAtX(absX)
          if (target) {
            dispatch({ type: 'MOVE_ANNOTATION', partId, id: drag.id, anchor: { measureId: target.measureId, dx: absX - target.measureX, dy: drag.baseDy + dy, at: atOf(target.measureId, absX) } })
          } else {
            dispatch({ type: 'MOVE_ANNOTATION', partId, id: drag.id, anchor: { measureId: ann.anchor.measureId, dx: drag.baseDx + dx, dy: drag.baseDy + dy, at: atOf(ann.anchor.measureId, absX) } })
          }
        } else {
          // Move the anchor (start). For a line body-drag both endpoints travel together, so
          // shift the end by the same delta; a start-handle drag moves only the anchor.
          dispatch({ type: 'MOVE_ANNOTATION', partId, id: drag.id, anchor: { measureId: ann.anchor.measureId, dx: drag.baseDx + dx, dy: drag.baseDy + dy, at: atOf(ann.anchor.measureId, mx0 + drag.baseDx + dx) } })
          if (ann.kind === 'line' && drag.kind === 'body') {
            dispatch({ type: 'STRETCH_ANNOTATION', partId, id: drag.id, endDX: drag.baseEndDX + dx, endDY: drag.baseEndDY + dy, endAt: endAtOf(ann.anchor.measureId, mx0 + drag.baseEndDX + dx) })
          }
        }
      }
      setDrag(null)
      setDelta({ dx: 0, dy: 0 })
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp) }
  }, [drag, annotations, dispatch, partId, measureX, measureAtX, surface]) // eslint-disable-line react-hooks/exhaustive-deps

  const beginDrag = (e: React.PointerEvent, ann: Annotation, kind: DragKind, lip?: { opening: number; nx: number; ny: number }) => {
    if (!isSharpshooterMode) return
    e.preventDefault()
    e.stopPropagation()
    // For an auto-placed mark, seed the drag from its rendered geometry so the release bakes a
    // concrete dx/dy (relative to measure/stave) — the reducer then clears `auto`, converting it to a
    // normal manual mark (behaves "until adjusted by the user, like ties").
    // Seed from where the mark is DRAWN (its beat-resolved position), relative to the anchor
    // measure's left edge — the release then records both px and the new beat anchor.
    const g = geomOf(ann)
    const mx = measureX(ann.anchor.measureId)
    if (!g || mx === null) return
    setDrag({
      id: ann.id,
      kind,
      startClientX: e.clientX,
      startClientY: e.clientY,
      baseDx: g.x - mx,
      baseDy: g.y - staveY,
      baseEndDX: ann.kind === 'line' ? g.x2 - mx : 0,
      baseEndDY: ann.kind === 'line' ? g.y2 - staveY : 0,
      baseScaleX: ann.kind === 'glyph' ? (ann.scaleX ?? 1) : 1,
      baseScaleY: ann.kind === 'glyph' ? (ann.scaleY ?? 1) : 1,
      scaleMode: ann.kind === 'glyph' ? glyphScaleMode(ann.symbolId) : null,
      glyphFs: ann.kind === 'glyph' ? 30 * (ann.scale ?? 1) : 0,
      baseOpening: lip?.opening ?? 0,
      nx: lip?.nx ?? 0,
      ny: lip?.ny ?? 1,
    })
    setDelta({ dx: 0, dy: 0 })
  }

  const liveOffset = (id: string, kind: DragKind): { dx: number; dy: number } =>
    drag && drag.id === id && drag.kind === kind ? delta : { dx: 0, dy: 0 }

  return (
    <div className="absolute inset-0" style={{ pointerEvents: 'none', zIndex: 30, overflow: 'visible' }}>
      {(draft ? [...annotations, draft] : annotations).map(ann => {
        const isDraft = ann === draft
        // A draft is drawn faded and never takes the pointer (the canvas owns the placing drag).
        const sharp = isSharpshooterMode && !isDraft
        const fade = isDraft ? DRAFT_OPACITY : 1
        const scaling = drag?.id === ann.id && drag.kind === 'scale'
        // A repeat sign re-snaps as it is scaled, so position it with the live scale.
        let placed: Annotation = ann
        if (scaling && isBarGlyph(ann)) { const l = liveScale(ann); placed = { ...ann, scaleX: l.sx, scaleY: l.sy } }
        const g = geomOf(placed)
        if (!g) return null

        // start point (anchor) with live body/start drag offset. Auto-placed (AI) marks take their
        // absolute (x,y) from the placement engine; manual marks resolve from their beat anchor.
        const bodyOff = liveOffset(ann.id, 'body')
        const startOff = drag?.id === ann.id && (drag.kind === 'body' || drag.kind === 'start') ? delta : { dx: 0, dy: 0 }
        const x = g.x + startOff.dx
        const y = g.y + startOff.dy

        const interactive = sharp || editingId === ann.id

        if (ann.kind === 'glyph') {
          const fs = 30 * (ann.scale ?? 1)
          const scMode = glyphScaleMode(ann.symbolId)
          const { sx, sy } = scaling ? liveScale(ann) : { sx: ann.scaleX ?? 1, sy: ann.scaleY ?? 1 }
          // Scale handle: bottom-right of the glyph box; for a repeat sign, of its ink (which sits
          // entirely above the box centre).
          const ink = isBarGlyph(ann) ? barGlyphBounds({ ...ann, scaleX: sx, scaleY: sy }, 0, 0) : null
          const handleLeft = ink ? `calc(50% + ${ink.x + ink.w}px)` : scMode === 'uniform' ? `calc(50% + ${(fs * sx) / 2}px)` : '50%'
          const handleTop = ink ? '50%' : `calc(50% + ${(fs * sy) / 2}px)`
          return (
            <div
              key={ann.id}
              className="absolute"
              style={{ left: x, top: y, transform: 'translate(-50%, -50%)', opacity: fade, pointerEvents: sharp ? 'auto' : 'none', cursor: sharp ? 'move' : 'default' }}
              onPointerDown={e => beginDrag(e, ann, 'body')}
            >
              <span style={{ display: 'inline-block', fontFamily: 'Bravura, serif', fontSize: fs, lineHeight: 1, color: '#18181b', userSelect: 'none', transform: `scale(${sx}, ${sy})`, transformOrigin: 'center' }}>
                {ann.glyph}
              </span>
              {sharp && scMode && (
                <div
                  title={scMode === 'vertical' ? 'Drag to stretch height' : 'Drag to scale'}
                  style={{
                    position: 'absolute',
                    left: handleLeft,
                    top: handleTop,
                    transform: 'translate(-50%, -50%)',
                    width: 11, height: 11, borderRadius: '9999px',
                    background: '#a78bfa', border: '1.5px solid #fff', cursor: 'ns-resize',
                    pointerEvents: 'auto',
                  }}
                  onPointerDown={e => beginDrag(e, ann, 'scale')}
                />
              )}
            </div>
          )
        }

        if (ann.kind === 'measureNumber') {
          const num = measureNumber(ann.anchor.measureId)
          return (
            <div
              key={ann.id}
              className="absolute"
              style={{ left: x, top: y, transform: 'translate(-50%, -50%)', pointerEvents: isSharpshooterMode ? 'auto' : 'none', cursor: isSharpshooterMode ? 'move' : 'default' }}
              onPointerDown={e => beginDrag(e, ann, 'body')}
            >
              <span
                style={{
                  display: 'inline-block', minWidth: 16, padding: '1px 4px', textAlign: 'center',
                  border: '1px solid #18181b', borderRadius: 2, fontFamily: 'serif', fontSize: 13,
                  fontWeight: 700, lineHeight: 1.1, color: '#18181b', background: 'rgba(255,255,255,0.6)',
                  userSelect: 'none',
                }}
              >
                {num ?? '?'}
              </span>
            </div>
          )
        }

        if (ann.kind === 'text') {
          return (
            <TextAnnotationView
              key={ann.id}
              x={x} y={y}
              text={ann.text}
              style={ann.style}
              editing={editingId === ann.id}
              interactive={interactive}
              isSharpshooterMode={isSharpshooterMode}
              onPointerDown={e => beginDrag(e, ann, 'body')}
              onStartEdit={() => setEditingId(ann.id)}
              onStopEdit={() => setEditingId(null)}
              onChangeText={text => dispatch({ type: 'UPDATE_TEXT_ANNOTATION', partId, id: ann.id, text })}
              onChangeStyle={style => dispatch({ type: 'UPDATE_TEXT_ANNOTATION', partId, id: ann.id, style })}
            />
          )
        }

        // line annotation. The end endpoint moves on a body-drag (both ends together) or an
        // end-handle drag, but stays put during a start-handle drag.
        // A piece cut at this canvas's edge keeps that end fixed while the other is dragged; only
        // the piece holding the line's start can be dragged as a whole.
        const endOff = liveOffset(ann.id, 'end')
        const x1 = g.hasStart ? x : g.x
        const y1 = g.hasStart ? y : g.y
        const x2 = g.x2 + (g.hasEnd ? bodyOff.dx + endOff.dx : 0)
        const y2 = g.y2 + (g.hasEnd ? bodyOff.dy + endOff.dy : 0)
        const isHairpin = ann.lineType === 'cresc' || ann.lineType === 'decresc'
        const len = Math.hypot(x2 - x1, y2 - y1)
        const openingNow = drag?.id === ann.id && drag.kind === 'opening'
          ? clampHairpinOpening(drag.baseOpening + 2 * (delta.dx * drag.nx + delta.dy * drag.ny))
          : ann.opening
        const shape = buildLineShape(ann.lineType, x1, y1, x2, y2, { segment: g.segment, opening: openingNow })
        // Opening handle: on the upper lip of a whole hairpin's open end; dragging it away from the
        // axis widens the mouth.
        let lip: { x: number; y: number; opening: number; nx: number; ny: number } | null = null
        if (isHairpin && sharp && g.hasStart && g.hasEnd && len > 0) {
          const ux = (x2 - x1) / len, uy = (y2 - y1) / len
          const nx = uy, ny = -ux                  // unit normal pointing to the upper lip
          const open = hairpinOpening(openingNow, len)
          const [ox, oy] = ann.lineType === 'cresc' ? [x2, y2] : [x1, y1]
          lip = { x: ox + nx * open / 2, y: oy + ny * open / 2, opening: hairpinOpening(ann.opening, len), nx, ny }
        }
        return (
          <svg key={ann.id} className="absolute" style={{ left: 0, top: 0, width: '100%', height: '100%', pointerEvents: 'none', overflow: 'visible', opacity: fade }}>
            {/* fat invisible hit line for body drag */}
            {shape.paths.map((p, i) => (
              <path key={`hit-${i}`} d={p.d} stroke="transparent" strokeWidth={12} fill="none"
                style={{ pointerEvents: sharp && g.hasStart ? 'stroke' : 'none', cursor: 'move' }}
                onPointerDown={e => beginDrag(e, ann, 'body')} />
            ))}
            {shape.paths.map((p, i) => (
              <path key={i} d={p.d} stroke="#18181b" strokeWidth={p.width ?? 1.4} fill="none"
                strokeDasharray={p.dashed ? '5 4' : undefined} strokeLinecap="round" strokeLinejoin="round" />
            ))}
            {shape.glyphs?.map((g, i) => (
              <text key={`g${i}`} x={g.x} y={g.y} fontFamily="Bravura, serif" fontSize={g.size} fill="#18181b">{g.text}</text>
            ))}
            {shape.texts?.map((t, i) => (
              <text key={`t${i}`} x={t.x} y={t.y} fontSize={t.size} fill="#18181b" fontStyle={t.italic ? 'italic' : 'normal'}>{t.text}</text>
            ))}
            {lip && (
              <rect x={lip.x - 5} y={lip.y - 5} width={10} height={10} rx={2} fill="#a78bfa" stroke="#fff" strokeWidth={1.5}
                style={{ pointerEvents: 'all', cursor: 'ns-resize' }}
                onPointerDown={e => beginDrag(e, ann, 'opening', lip!)}>
                <title>Drag to change the opening</title>
              </rect>
            )}
            {sharp && (
              <>
                {g.hasStart && (
                  <circle cx={x1} cy={y1} r={6} fill="#a78bfa" stroke="#fff" strokeWidth={1.5}
                    style={{ pointerEvents: 'all', cursor: 'grab' }} onPointerDown={e => beginDrag(e, ann, 'start')} />
                )}
                {g.hasEnd && g.hasStart && (
                  <circle cx={x2} cy={y2} r={6} fill="#a78bfa" stroke="#fff" strokeWidth={1.5}
                    style={{ pointerEvents: 'all', cursor: 'grab' }} onPointerDown={e => beginDrag(e, ann, 'end')} />
                )}
              </>
            )}
          </svg>
        )
      })}
    </div>
  )
}

function TextAnnotationView({
  x, y, text, style, editing, interactive, isSharpshooterMode,
  onPointerDown, onStartEdit, onStopEdit, onChangeText, onChangeStyle,
}: {
  x: number; y: number; text: string; style: TextAnnotationStyle
  editing: boolean; interactive: boolean; isSharpshooterMode: boolean
  onPointerDown: (e: React.PointerEvent) => void
  onStartEdit: () => void; onStopEdit: () => void
  onChangeText: (t: string) => void; onChangeStyle: (s: TextAnnotationStyle) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  useEffect(() => { if (editing) inputRef.current?.focus() }, [editing])

  // Local buffer for the font-size field so it can be fully cleared while typing. Mirrors the
  // committed style.fontSize, but holds raw digits ('' allowed) until the field loses focus.
  const [fsText, setFsText] = useState(String(style.fontSize))
  useEffect(() => { setFsText(String(style.fontSize)) }, [style.fontSize])
  const commitFontSize = () => {
    const n = Math.max(8, Math.min(72, Number(fsText) || style.fontSize))
    setFsText(String(n))
    if (n !== style.fontSize) onChangeStyle({ ...style, fontSize: n })
  }

  // End editing on a click outside the box (not on blur — clicking the format bar blurs the
  // input, and a blur-to-close would dismiss the bar before the click registers).
  useEffect(() => {
    if (!editing) return
    const onDocDown = (e: PointerEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) onStopEdit()
    }
    // Defer so the spawning click doesn't immediately close the fresh editor.
    const t = setTimeout(() => document.addEventListener('pointerdown', onDocDown), 0)
    return () => { clearTimeout(t); document.removeEventListener('pointerdown', onDocDown) }
  }, [editing, onStopEdit])

  const fontStyle: React.CSSProperties = {
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    fontWeight: style.bold ? 700 : 400,
    fontStyle: style.italic ? 'italic' : 'normal',
    color: '#18181b',
    whiteSpace: 'nowrap',
    lineHeight: 1.1,
  }

  // While editing, swallow pointer/mouse events so clicks inside the box or its format bar
  // don't fall through to the canvas (which would spawn another mark / place a note).
  const stop = (e: React.SyntheticEvent) => e.stopPropagation()

  return (
    <div className="absolute" style={{ left: x, top: y, transform: 'translate(-50%, -50%)', pointerEvents: interactive ? 'auto' : 'none' }}>
      {editing ? (
        <div ref={boxRef} className="relative" onPointerDown={stop} onMouseDown={stop} onMouseUp={stop} onClick={stop} onDoubleClick={stop}>
          {/* mini format bar */}
          <div className="absolute -top-9 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-md border border-white/15 bg-zinc-900 px-1.5 py-1 shadow-lg" style={{ pointerEvents: 'auto' }}>
            <select
              value={style.fontFamily}
              onChange={e => onChangeStyle({ ...style, fontFamily: e.target.value })}
              className="h-6 rounded bg-white/10 px-1 text-[11px] text-white"
            >
              {FONT_OPTIONS.map(f => <option key={f} value={f} className="bg-zinc-900">{f}</option>)}
            </select>
            <input
              type="text" inputMode="numeric"
              value={fsText}
              onChange={e => {
                const v = e.target.value.replace(/\D/g, '')
                setFsText(v)
                const n = Number(v)
                if (v !== '' && n >= 8 && n <= 72) onChangeStyle({ ...style, fontSize: n })
              }}
              onBlur={commitFontSize}
              onKeyDown={e => { if (e.key === 'Enter') commitFontSize() }}
              className="h-6 w-12 rounded bg-white/10 px-1 text-[11px] text-white"
            />
            <button onClick={() => onChangeStyle({ ...style, bold: !style.bold })}
              className={`rounded p-1 ${style.bold ? 'bg-violet-500/40 text-white' : 'text-white/60 hover:bg-white/10'}`}><Bold className="h-3 w-3" /></button>
            <button onClick={() => onChangeStyle({ ...style, italic: !style.italic })}
              className={`rounded p-1 ${style.italic ? 'bg-violet-500/40 text-white' : 'text-white/60 hover:bg-white/10'}`}><Italic className="h-3 w-3" /></button>
          </div>
          <input
            ref={inputRef}
            value={text}
            onChange={e => onChangeText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === 'Escape') onStopEdit() }}
            style={{ ...fontStyle, background: 'rgba(255,255,255,0.9)', border: '1px solid rgba(124,58,237,0.7)', borderRadius: 4, padding: '0 4px', outline: 'none', minWidth: 40 }}
            size={Math.max(text.length, 4)}
          />
        </div>
      ) : (
        <span
          style={{ ...fontStyle, cursor: interactive ? 'move' : 'default', userSelect: 'none' }}
          onPointerDown={onPointerDown}
          onDoubleClick={() => { if (isSharpshooterMode) onStartEdit() }}
        >
          {text || ' '}
        </span>
      )}
    </div>
  )
}
