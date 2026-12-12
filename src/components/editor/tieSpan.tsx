// A tie/slur drag that leaves the system it started on. Page view draws one canvas per system, and
// a drag lives inside one canvas, so when the pointer leaves the source system mid-drag the canvas
// posts the drag's start here (ScoreEditor holds it until the button is released). The canvas of
// the same part under the pointer then locks the dragging end onto its nearest notehead and, on
// release, builds the tie against the whole part. The tie itself needs nothing special: it is two
// note ids, and the renderer already draws a tie crossing a system break as two half-curves.

export interface TieSpan {
  /** The part the drag started on (for a grand staff, the stave's own part). */
  partId: string
  fromId: string
  fromPitchId: string
  /** Reported by the canvas under the pointer, so the source canvas can draw its half: which way
   *  the tie runs from the source, and whether the dragging end has locked onto a head. */
  target?: { forward: boolean; locked: boolean }
}

export interface TieSpanRelay {
  span: TieSpan | null
  begin: (span: TieSpan) => void
  /** The target canvas reports where the drag is aimed; a no-op when nothing changed. */
  aim: (target: NonNullable<TieSpan['target']>) => void
  end: () => void
}

/** Grey drag-preview arc, bulging up — the shape the slur will engrave to. Dots mark the ends that
 *  sit on noteheads (a half-arc running to the system's edge has only one). */
export function TieArcPreview({ x1, y1, x2, y2, locked, dots, lift = 28 }: {
  x1: number; y1: number; x2: number; y2: number
  locked: boolean
  dots: [boolean, boolean]
  lift?: number
}) {
  const mx = (x1 + x2) / 2
  const my = Math.min(y1, y2) - lift
  return (
    <svg
      className="absolute pointer-events-none"
      style={{ left: 0, top: 0, width: '100%', height: '100%', zIndex: 25, overflow: 'visible' }}
    >
      <path
        d={`M ${x1} ${y1} Q ${mx} ${my} ${x2} ${y2}`}
        fill="none"
        stroke="rgba(120,120,120,0.7)"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeDasharray={locked ? undefined : '4 3'}
      />
      {dots[0] && <circle cx={x1} cy={y1} r={4} fill="rgba(120,120,120,0.8)" />}
      {dots[1] && <circle cx={x2} cy={y2} r={4} fill={locked ? 'rgba(120,120,120,0.8)' : 'rgba(120,120,120,0.4)'} />}
    </svg>
  )
}
