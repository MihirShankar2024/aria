/**
 * Engrave one SYSTEM — every staff of the score for a run of measures — into SVG.
 *
 * Two passes. The first draws each staff on its own scratch surface at y = 0, purely to learn how
 * far its ink reaches above and below the staff lines (notes, stems, ties, marks). The second
 * stacks the staves at MuseScore's staff distances — pushed apart only where that ink would
 * collide — and draws them for real into one SVG, with the system furniture: the left connector,
 * brackets and braces, instrument names, the measure number, the tempo mark and the annotations.
 *
 * Drawing itself is `drawStaffInto`, the same core the editor uses, so notation looks identical.
 */
import { Renderer, StaveConnector, type Stave } from 'vexflow'
import type { Score } from '../../../types/score'
import { drawStaffInto, headCenterOffset, sliceStaffSpec, STAFF_SPACE_PX, type DrawnStaff, type MeasureRange, type SystemLayout } from '../../vexflow/renderer'
import { measuredHeadOffset, surfaceFromLayout } from '../../annotations/beatAnchor'
import type { StaffGroup } from '../../vexflow/staffSpecs'
import { drawMark, markBounds, resolveMarks, type PlacedMark } from './marks'
import { PRINT_STYLE, PRINT_TEXT, pt, sp } from './profile'

const SVG_NS = 'http://www.w3.org/2000/svg'

/** SMuFL metronome-mark quarter note (metNoteQuarterUp). */
const MET_QUARTER = String.fromCodePoint(0xeca5)

export interface EngraveSystemInput {
  score: Score
  groups: StaffGroup[]
  range: MeasureRange
  /** This system's justified layout (print spacing). */
  layout: SystemLayout
  /** Virtual x where the staves begin. */
  x0: number
  /** Instrument label per group, already chosen (full on the first system, short after). */
  labels: string[]
  /** Print the measure number at the system start (every system but the first). */
  measureNumber: boolean
  /** Close with a final barline (the score's last system). */
  isLast: boolean
}

export interface EngravedSystem {
  /** SVG markup, in virtual px, with the first staff's top line at y = 0. */
  markup: string
  /** Ink above the first top line. */
  above: number
  /** First top line → last bottom line. */
  block: number
  /** Ink below the last bottom line. */
  below: number
}

/** One staff of this system, flattened out of its group. */
interface Row {
  group: StaffGroup
  groupIndex: number
  indexInGroup: number
  spec: ReturnType<typeof sliceStaffSpec>
  /** The grand staff's treble measures (bass follows the treble's signatures). */
  sigMeasures?: ReturnType<typeof sliceStaffSpec>['measures']
  annotations: NonNullable<StaffGroup['staves'][number]['part']['annotations']>
  ties: NonNullable<StaffGroup['staves'][number]['part']['ties']>
  /** The staff's whole part (display space): lines and ties are followed across systems with it. */
  partMeasures: StaffGroup['staves'][number]['spec']['measures']
}

/** Ink extent of a drawn staff relative to its own top and bottom lines. */
function inkExtent(drawn: DrawnStaff, marks: PlacedMark[], topLine: number, bottomLine: number) {
  const half = STAFF_SPACE_PX / 2
  let top = topLine
  let bottom = bottomLine
  for (const n of drawn.notes) {
    top = Math.min(top, n.stemTopY, ...n.ys.map(y => y - half))
    bottom = Math.max(bottom, n.stemBottomY, ...n.ys.map(y => y + half))
  }
  for (const g of drawn.glyphs) {
    const h = (g.h ?? STAFF_SPACE_PX) / 2
    top = Math.min(top, g.y - h)
    bottom = Math.max(bottom, g.y + h)
  }
  for (const t of drawn.ties) {
    // A tie's arch peaks at roughly three quarters of its control-point offset.
    const bulge = Math.abs(t.cp1) * 0.75
    if (t.direction < 0) top = Math.min(top, Math.min(t.startY, t.endY) - bulge)
    else bottom = Math.max(bottom, Math.max(t.startY, t.endY) + bulge)
  }
  for (const m of marks) {
    const r = markBounds(m)
    top = Math.min(top, r.y)
    bottom = Math.max(bottom, r.y + r.h)
  }
  return { above: topLine - top, below: bottom - bottomLine }
}

function scratchContext() {
  const div = document.createElement('div')
  const renderer = new Renderer(div, Renderer.Backends.SVG)
  return renderer.getContext()
}

function textEl(doc: Document, attrs: Record<string, string | number>, text: string): SVGElement {
  const node = doc.createElementNS(SVG_NS, 'text')
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  node.textContent = text
  return node
}

/**
 * Fill a text element, setting ♭/♯ in Bravura's accidental glyphs: the text font's own (fallback)
 * accidentals sit oddly spaced, and engraved names use the music font's signs.
 */
const ACCIDENTAL_GLYPH: Record<string, string> = { '\u266d': '\ue260', '\u266f': '\ue262' }
function appendWithAccidentals(text: SVGElement, label: string, size: number): void {
  const doc = text.ownerDocument
  for (const part of label.split(/([\u266d\u266f])/)) {
    if (!part) continue
    const glyph = ACCIDENTAL_GLYPH[part]
    if (!glyph) { text.appendChild(doc.createTextNode(part)); continue }
    const span = doc.createElementNS(SVG_NS, 'tspan')
    span.setAttribute('font-family', 'Bravura')
    span.setAttribute('font-size', String(size * 0.95))
    span.textContent = glyph
    text.appendChild(span)
  }
}

export function engraveSystem(input: EngraveSystemInput): EngravedSystem {
  const { score, groups, range, layout, x0 } = input

  const rows: Row[] = []
  groups.forEach((group, groupIndex) => {
    // Continuing systems restate clef and key but not the meter (unless it changes here).
    const slice = (spec: typeof group.staves[number]['spec']) => sliceStaffSpec(spec, range, { restateTimeSig: false })
    const treble = group.type === 'grand' ? slice(group.staves[0].spec) : undefined
    group.staves.forEach((st, indexInGroup) => {
      rows.push({
        group, groupIndex, indexInGroup,
        spec: slice(st.spec),
        sigMeasures: group.type === 'grand' && indexInGroup === 1 ? treble?.measures : undefined,
        annotations: st.part.annotations ?? [],
        ties: st.part.ties ?? [],
        partMeasures: st.spec.measures,
      })
    })
  })

  const drawRow = (ctx: ReturnType<typeof scratchContext>, row: Row, staveY: number, final: boolean) =>
    drawStaffInto(ctx, {
      measures: row.spec.measures,
      timeSig: row.spec.timeSig,
      keySig: row.spec.keySig,
      clef: row.spec.clef,
      ties: row.ties,
      staveY,
      x0,
      sys: layout,
      // The opening tempo belongs to the top staff only; `drawStaffInto` reports it, we print it.
      initialTempo: rows[0] === row ? score.tempo : undefined,
      tempoChanges: rows[0] === row ? score.tempoChanges : [],
      ledgerGuides: false,
      sigMeasures: row.sigMeasures,
      finalBarline: final && input.isLast,
      carriedTimeSig: row.spec.carriedTimeSig,
      courtesy: row.spec.courtesy,
      centerMeasureRests: true,
      partialTiesFrom: row.partMeasures.flatMap(m => m.notes),
    })

  const marksFor = (row: Row, drawn: DrawnStaff, staveY: number): PlacedMark[] => {
    const stave = drawn.staves[0]
    if (!stave) return []
    return resolveMarks({
      annotations: row.annotations,
      measures: row.spec.measures,
      partMeasures: row.partMeasures,
      range,
      drawn,
      // This system's own columns, with the notehead offset measured from the heads it drew.
      surface: surfaceFromLayout(row.partMeasures, range.start, layout, x0,
        measuredHeadOffset(drawn.notes, li => drawn.measures[li]?.noteStartX, layout, headCenterOffset())),
      staveY,
      topLineY: stave.getYForLine(0),
      bottomLineY: stave.getYForLine(4),
    })
  }

  const boxedAtStart = () =>
    rows.some(r => r.annotations.some(a => a.kind === 'measureNumber' && a.anchor.measureId === r.spec.measures[0]?.id))

  // ── Pass 1: measure each staff's ink at y = 0 ────────────────────────────────
  const extents = rows.map(row => {
    const drawn = drawRow(scratchContext(), row, 0, true)
    const stave = drawn.staves[0]
    const topLine = stave ? stave.getYForLine(0) : 0
    const bottomLine = stave ? stave.getYForLine(4) : sp(4)
    const ext = inkExtent(drawn, marksFor(row, drawn, 0), topLine, bottomLine)
    return { ...ext, lineOffset: topLine, hasTempo: drawn.tempoMarks.length > 0 }
  })
  // Room the top staff needs above it for the tempo mark (which clears the notes) and the number.
  if (extents.length > 0) {
    const e = extents[0]
    const tempo = e.hasTempo ? Math.max(sp(2.5), e.above + sp(1.5)) + pt(PRINT_TEXT.tempoPt) * 0.8 : 0
    const number = input.measureNumber && !boxedAtStart() ? sp(2) + pt(PRINT_TEXT.measureNumberPt) * 0.8 : 0
    e.above = Math.max(e.above, tempo, number)
  }

  // ── Stack: top line of each staff, in system coordinates (first top line = 0) ─
  const topLines: number[] = []
  rows.forEach((row, i) => {
    if (i === 0) { topLines.push(0); return }
    const prev = rows[i - 1]
    const sameGroup = prev.groupIndex === row.groupIndex
    const min = sp(sameGroup ? PRINT_STYLE.akkoladeDistance : PRINT_STYLE.staffDistance)
    const needed = extents[i - 1].below + extents[i].above + sp(PRINT_STYLE.inkClearance)
    topLines.push(topLines[i - 1] + sp(4) + Math.max(min, needed))
  })

  const above = extents[0]?.above ?? 0
  const below = extents[extents.length - 1]?.below ?? 0
  const block = rows.length ? topLines[topLines.length - 1] + sp(4) : 0

  // ── Pass 2: draw for real into one SVG ───────────────────────────────────────
  const host = document.createElement('div')
  const renderer = new Renderer(host, Renderer.Backends.SVG)
  const ctx = renderer.getContext()
  const staffRight = x0 + layout.staveWidths.reduce((a, b) => a + b, 0)
  renderer.resize(staffRight + sp(4), block + above + below)
  const svg = host.querySelector('svg')!
  const doc = svg.ownerDocument

  const drawnRows: DrawnStaff[] = []
  const marks: PlacedMark[] = []
  rows.forEach((row, i) => {
    const staveY = topLines[i] - extents[i].lineOffset
    const drawn = drawRow(ctx, row, staveY, true)
    drawnRows.push(drawn)
    marks.push(...marksFor(row, drawn, staveY))
  })
  for (const m of marks) drawMark(svg, m)

  const firstStaves = drawnRows.map(d => d.staves[0]).filter((s): s is Stave => !!s)
  const connect = (top: Stave, bottom: Stave, type: Parameters<StaveConnector['setType']>[0]) =>
    new StaveConnector(top, bottom).setType(type).setContext(ctx).draw()

  // The system's left barline joins every staff.
  if (firstStaves.length > 1) connect(firstStaves[0], firstStaves[firstStaves.length - 1], 'singleLeft')

  // Braces for grand staves (whose barlines run through both staves); one bracket for each run of
  // two or more single-staff instruments.
  let run: number[] = []
  const flushRun = () => {
    if (run.length >= 2) connect(firstStaves[run[0]], firstStaves[run[run.length - 1]], 'bracket')
    run = []
  }
  rows.forEach((row, i) => {
    if (row.group.type === 'grand') {
      flushRun()
      if (row.indexInGroup === 1) {
        const treble = drawnRows[i - 1]
        const bass = drawnRows[i]
        connect(treble.staves[0], bass.staves[0], 'brace')
        treble.staves.forEach((st, m) => {
          const last = m === treble.staves.length - 1
          connect(st, bass.staves[m], last && input.isLast ? 'boldDoubleRight' : 'singleRight')
        })
      }
    } else {
      run.push(i)
    }
  })
  flushRun()

  // Instrument names, right-aligned in the column left of the bracket, centred on their staves.
  const nameRight = x0 - sp(PRINT_STYLE.bracketWidth + PRINT_STYLE.nameGap)
  groups.forEach((_, gi) => {
    const label = input.labels[gi]
    if (!label) return
    const idx = rows.map((r, i) => (r.groupIndex === gi ? i : -1)).filter(i => i >= 0)
    if (idx.length === 0) return
    const top = topLines[idx[0]]
    const bottom = topLines[idx[idx.length - 1]] + sp(4)
    const name = textEl(doc, {
      x: nameRight, y: (top + bottom) / 2,
      'font-family': PRINT_TEXT.family, 'font-size': pt(PRINT_TEXT.instrumentPt),
      'text-anchor': 'end', 'dominant-baseline': 'central', fill: '#000',
    }, '')
    appendWithAccidentals(name, label, pt(PRINT_TEXT.instrumentPt))
    svg.appendChild(name)
  })

  // Measure number above the system's first barline — unless the user boxed that measure's number
  // themselves, which would print it twice.
  const firstMeasure = rows[0]?.spec.measures[0]
  if (input.measureNumber && firstMeasure && !boxedAtStart()) {
    svg.appendChild(textEl(doc, {
      x: x0, y: -sp(2),
      'font-family': PRINT_TEXT.family, 'font-size': pt(PRINT_TEXT.measureNumberPt), fill: '#000',
    }, String(firstMeasure.number)))
  }

  // Tempo marks over the top staff, aligned with the first note of their measure.
  const top = drawnRows[0]
  if (top) {
    for (const tm of top.tempoMarks) {
      const mi = rows[0].spec.measures.findIndex(m => m.number === tm.measureNumber)
      const g = top.measures[mi]
      if (!g) continue
      const inkTop = Math.min(0, ...top.notes.filter(n => n.measureIndex === mi).map(n => Math.min(n.stemTopY, ...n.ys)))
      const size = pt(PRINT_TEXT.tempoPt)
      const text = textEl(doc, {
        x: g.noteStartX, y: Math.min(-sp(2.5), inkTop - sp(1.5)),
        'font-family': PRINT_TEXT.family, 'font-size': size, 'font-weight': 700, fill: '#000',
      }, '')
      const note = doc.createElementNS(SVG_NS, 'tspan')
      note.setAttribute('font-family', 'Bravura')
      note.setAttribute('font-size', String(size * 1.4))
      note.textContent = MET_QUARTER
      text.appendChild(note)
      text.appendChild(doc.createTextNode(`\u2002= ${tm.tempo}`))
      svg.appendChild(text)
    }
  }

  // VexFlow puts the default paint (fill, stroke, font) on the root <svg>; carry it onto a group
  // so the markup can be dropped into a page SVG unchanged.
  const keep = ['stroke-width', 'stroke-dasharray', 'fill', 'stroke', 'font-family', 'font-size', 'font-weight', 'font-style']
  const attrs = keep
    .map(name => [name, svg.getAttribute(name)] as const)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}="${v}"`)
    .join(' ')
  return { markup: `<g ${attrs}>${svg.innerHTML}</g>`, above, block, below }
}
