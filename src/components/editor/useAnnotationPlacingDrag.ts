import { useEffect, useRef, useState, type RefObject } from 'react'
import type { CatalogEntry } from '../../lib/annotations/catalog'
import { spawnGesture, type Pt } from './annotationSpawn'

/** A placing drag in progress: pressed at `a`, pointer now at `b` (container px). */
export interface PlacingDrag<C> {
  a: Pt
  b: Pt
  /** Canvas-specific context captured at press (e.g. which stave of a grand staff). */
  ctx: C
  /** True once the pointer has left the tap tolerance — the mark is being sized. */
  moved: boolean
}

/**
 * Adjust-while-placing for annotation marks that have a sizing gesture (see `spawnGesture`).
 * The canvas calls `begin` on mousedown; from then on the drag is tracked at the window level, so
 * sizing a hairpin below the staff or an 8va above it keeps working when the pointer leaves the
 * card. Release commits: a real drag → `onCommit(a, b, ctx)`, a tap → `onTap(a, ctx)`, except for
 * gestures where a tap is itself meaningful (endings: one bar), which always commit. Escape cancels.
 *
 * The window listeners are attached inside `begin`, synchronously — not in an effect after the
 * re-render — so a quick flick whose release lands before React commits is still caught.
 */
export function useAnnotationPlacingDrag<C>(opts: {
  containerRef: RefObject<HTMLDivElement | null>
  entry: CatalogEntry | null
  enabled: boolean
  tolerance: number
  onCommit: (a: Pt, b: Pt, ctx: C) => void
  onTap: (a: Pt, ctx: C, altKey: boolean) => void
}) {
  const { entry, enabled } = opts
  const [drag, setDrag] = useState<PlacingDrag<C> | null>(null)
  const optsRef = useRef(opts)
  useEffect(() => { optsRef.current = opts })
  const detachRef = useRef<(() => void) | null>(null)
  useEffect(() => () => detachRef.current?.(), [])

  const gesture = entry ? spawnGesture(entry) : null

  /** Start a placing drag at container point `a`. False when the armed mark has no gesture. */
  const begin = (a: Pt, ctx: C): boolean => {
    if (!enabled || !gesture) return false
    detachRef.current?.()
    let cur: PlacingDrag<C> = { a, b: a, ctx, moved: false }
    setDrag(cur)

    const toLocal = (e: MouseEvent): Pt | null => {
      const r = optsRef.current.containerRef.current?.getBoundingClientRect()
      return r ? { x: e.clientX - r.left, y: e.clientY - r.top } : null
    }
    const beyond = (b: Pt) => {
      const tol = optsRef.current.tolerance
      return Math.abs(b.x - a.x) > tol || Math.abs(b.y - a.y) > tol
    }
    const onMove = (e: MouseEvent) => {
      const b = toLocal(e)
      if (!b) return
      cur = { ...cur, b, moved: cur.moved || beyond(b) }
      setDrag(cur)
    }
    const onUp = (e: MouseEvent) => {
      detach()
      const b = toLocal(e) ?? cur.b
      const moved = cur.moved || beyond(b)
      if (moved || gesture === 'bars') optsRef.current.onCommit(a, b, ctx)
      else optsRef.current.onTap(a, ctx, e.altKey)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') detach() }
    const detach = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('keydown', onKey)
      detachRef.current = null
      setDrag(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('keydown', onKey)
    detachRef.current = detach
    return true
  }

  /** Whether the live drag should show a preview (sized, or a gesture where a tap already shapes it). */
  const showsDraft = !!drag && (drag.moved || gesture === 'bars')
  return { drag, begin, showsDraft }
}
