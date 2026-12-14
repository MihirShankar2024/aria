import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Play, Square, Undo2, Redo2, Trash2, Mic, Music2, Headphones, MousePointer2 } from 'lucide-react'
import { StaffCanvas } from '../editor/StaffCanvas'
import { LengthPicker, AccidentalPicker } from '../editor/DockPickers'
import { useNoteSelection } from '../editor/useNoteSelection'
import { SelectionRubberBand } from '../editor/SelectionRubberBand'
import { parseSelKey, TUPLET_PRESETS } from '../editor/noteSelection'
import { Popover, PopoverTrigger, PopoverContent } from '../ui/popover'
import { useUndoRedo } from '../../hooks/useUndoRedo'
import { startPreview } from '../../lib/audio/preview'
import { getInstrument, isInRange } from '../../lib/instruments'
import { resolvePartAccidentals } from '../../lib/accidentals'
import { respellNotes } from '../../lib/transcription/respell'
import { spellingToMidi } from '../../lib/transcription/spell'
import { cn } from '../../lib/utils'
import { planRippleInsert } from '../../lib/transcription/ripple'
import { LeadInRestButton } from './LeadInRestButton'
import type { Accidental, Duration, KeySig, Score, Tie } from '../../types/score'

type PlayTarget = 'notes' | 'recording' | 'both'

const btn = 'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition'
const idle = 'text-white/70 hover:text-white hover:bg-white/10'
const on = 'bg-violet-500/25 text-violet-100'

export type ReviewPaneHandle = {
  /** Respell the notes currently on the staff into `key`. One undo step; other edits stay. */
  adoptKey: (keySig: KeySig) => void
}

/**
 * The proposal on a real Aria staff, editable with a compact tool set and its own undo stack
 * (a local `useUndoRedo` over a throwaway score — nothing reaches the main score until Insert).
 * Remounted (via `key`) whenever the transcription is regenerated.
 */
export const ReviewPane = forwardRef<ReviewPaneHandle, {
  initialScore: Score
  transposedView: boolean
  recording: AudioBuffer | null
  recordingStartSec: number
  /** Latest edited score, so the dialog can read it back on Insert. */
  onChange: (score: Score) => void
  /** Snap grid (re-transcribes in the dialog). Omitted → control hidden (restored sessions). */
  grid?: 1 | 2
  onGridChange?: (g: 1 | 2) => void
  /** Octaves the automatic placement already applied (shown in the octave control's tooltip). */
  autoOctaves: number
  /** Would-be legato slurs (id prefix `legato:`). Not on the score until the toggle is on. */
  legatoTies?: Tie[]
}>(function ReviewPane({
  initialScore,
  transposedView,
  recording,
  recordingStartSec,
  onChange,
  grid,
  onGridChange,
  autoOctaves,
  legatoTies = [],
}, ref) {
  const { score, dispatch, dispatchBatch, undo, redo } = useUndoRedo(initialScore)

  // Lead-in rests: push the whole line later (one undo step), via the same planner as the insert.
  const leadSeq = useRef(0)
  const addLeadIn = (units: number) => {
    leadSeq.current += 1
    const plan = planRippleInsert({ score, partId: score.parts[0].id, measureIndex: 0, gapIndex: 0, events: [], restUnits: units, seed: `lead${leadSeq.current}` })
    if (plan.ok) dispatchBatch(plan.actions)
  }
  const part = score.parts[0]

  // Key: an edit on the notes already here. The project signature is applied later, at the
  // measure the transcription is inserted into — not by rebuilding this staff.
  useImperativeHandle(ref, () => ({
    adoptKey(keySig) {
      if (score.globalKeySig.fifths === keySig.fifths && score.globalKeySig.mode === keySig.mode) return
      const sounding = resolvePartAccidentals(part.measures, part.ties, score.globalKeySig)
      dispatchBatch([
        { type: 'SET_GLOBAL_KEY_SIG', keySig },
        {
          type: 'APPLY_MEASURE_NOTES',
          edits: part.measures.map(m => ({
            partId: part.id,
            measureId: m.id,
            notes: respellNotes(m.notes, sounding, keySig),
          })),
        },
      ])
    },
  }), [score, part, dispatchBatch])

  // Octave: an EDIT on the current notes (keeps the user's other edits; one undo step). Moving every
  // pitch's octave equally preserves spelling, accidental memory and tie/pitch identities.
  const shiftOctave = (k: number) => {
    const all = part.measures.flatMap(m => m.notes.flatMap(e => (e.type === 'note' ? e.pitches : [])))
    if (all.length === 0 || all.some(p => p.octave + k < 0 || p.octave + k > 8)) return
    dispatch({
      type: 'APPLY_MEASURE_NOTES',
      edits: part.measures.map(m => ({
        partId: part.id,
        measureId: m.id,
        notes: m.notes.map(e => (e.type === 'note' ? { ...e, pitches: e.pitches.map(p => ({ ...p, octave: p.octave + k })) } : e)),
      })),
    })
  }
  const instName = getInstrument(part.instrument).displayName
  const autoLabel = autoOctaves === 0 ? 'as sung' : `${autoOctaves > 0 ? 'up' : 'down'} ${Math.abs(autoOctaves)} octave${Math.abs(autoOctaves) === 1 ? '' : 's'}`

  const [duration, setDuration] = useState<Duration>('quarter')
  const [dotted, setDotted] = useState(false)
  const [rest, setRest] = useState(false)
  const [accidental, setAccidental] = useState<Accidental>(null)
  const [deleteMode, setDeleteMode] = useState(false)
  const [tieMode, setTieMode] = useState(false)
  const [selectMode, setSelectMode] = useState(false)
  const [playing, setPlaying] = useState<PlayTarget | null>(null)
  const [legato, setLegato] = useState(false)
  const stopRef = useRef<(() => void) | null>(null)

  // Legato is a view of the take, not a new transcription: on adds the precomputed spans whose
  // notes are still there, off removes only those ids. One undo step; other edits stay.
  const toggleLegato = () => {
    const ties = part.ties ?? []
    if (legato) {
      setLegato(false)
      const gone = ties.filter(t => t.id.startsWith('legato:'))
      if (gone.length) dispatchBatch(gone.map(t => ({ type: 'REMOVE_TIE', partId: part.id, tieId: t.id })))
      return
    }
    setLegato(true)
    const heads = new Set<string>()
    for (const m of part.measures) for (const e of m.notes) {
      if (e.type === 'note') for (const p of e.pitches) heads.add(`${e.id}|${p.id}`)
    }
    const present = new Set(ties.map(t => t.id))
    const adding = legatoTies.filter(t => {
      if (present.has(t.id)) return false
      if (!heads.has(`${t.from.note}|${t.from.pitch}`) || !heads.has(`${t.to.note}|${t.to.pitch}`)) return false
      return !ties.some(e => e.from.note === t.from.note && e.from.pitch === t.from.pitch && e.to.note === t.to.note && e.to.pitch === t.to.pitch)
    })
    if (adding.length === 0) return
    const fromHeads = new Set(adding.map(t => `${t.from.note}|${t.from.pitch}`))
    const toHeads = new Set(adding.map(t => `${t.to.note}|${t.to.pitch}`))
    // ADD_TIES evicts an existing curve that shares a head. Put those back in the same action
    // so a duration tie on a split note (and any user slur) survives next to the legato mark.
    const keep = ties.filter(t => !t.id.startsWith('legato:') && (fromHeads.has(`${t.from.note}|${t.from.pitch}`) || toHeads.has(`${t.to.note}|${t.to.pitch}`)))
    dispatch({ type: 'ADD_TIES', partId: part.id, ties: [...keep, ...adding] })
  }

  const selection = useNoteSelection(score, dispatch)
  const { selectedNoteIds, clear: clearSelection } = selection
  // Playback works in event ids; a partially-selected chord scopes to the whole event.
  const selectedEventIds = useMemo(() => new Set([...selectedNoteIds].map(k => parseSelKey(k).id)), [selectedNoteIds])

  const [toast, setToast] = useState<{ msg: string; id: number } | null>(null)
  const toastTimer = useRef(0)
  const showToast = useCallback((msg: string) => {
    setToast({ msg, id: Date.now() })
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 1600)
  }, [])
  useEffect(() => () => window.clearTimeout(toastTimer.current), [])

  useEffect(() => { onChange(score) }, [score, onChange])

  // Tool modes are mutually exclusive; leaving Select drops the selection.
  const setMode = (mode: 'select' | 'tie' | 'delete' | null) => {
    setSelectMode(mode === 'select')
    setTieMode(mode === 'tie')
    setDeleteMode(mode === 'delete')
    if (mode !== 'select') clearSelection()
  }
  const setModeRef = useRef(setMode)
  const selectModeRef = useRef(selectMode)
  const selectionRef = useRef(selection)
  useLayoutEffect(() => {
    setModeRef.current = setMode
    selectModeRef.current = selectMode
    selectionRef.current = selection
  })

  // The dialog owns the keyboard while open (ScoreEditor's handler is suspended), so undo and the
  // Select tool's shortcuts live here, mirroring the main editor. Capture phase so Escape can be
  // claimed (clear selection / leave Select) before the dialog treats it as "close".
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return
      const sel = selectionRef.current
      const hasSel = sel.getSelection().size > 0
      const k = e.key.toLowerCase()
      if (e.metaKey || e.ctrlKey) {
        if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo() }
        else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo() }
        else if (k === 'a') { e.preventDefault(); setModeRef.current('select'); sel.selectAll() }
        else if ((k === 'c' || k === 'x') && hasSel) {
          e.preventDefault()
          const n = k === 'c' ? sel.copySelected() : sel.cutSelected()
          if (n) showToast(`${k === 'c' ? 'Copied' : 'Cut and copied'} ${n} ${n === 1 ? 'note' : 'notes'}`)
          // Back to note entry so the cursor is live and ⌘V has somewhere to paste.
          setModeRef.current(null)
        }
        return
      }
      if (e.altKey) return
      const selecting = selectModeRef.current
      switch (e.key) {
        case 's':
          setModeRef.current(selecting ? null : 'select')
          break
        case 'ArrowUp': case 'ArrowDown':
          if (!selecting || !hasSel) break
          e.preventDefault()
          sel.transposeSelected((e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 12 : 1))
          break
        case 'Backspace': case 'Delete':
          if (!selecting || !hasSel) break
          e.preventDefault()
          sel.deleteSelected()
          break
        case 'Escape':
          if (!selecting) break
          e.preventDefault()
          e.stopPropagation()
          if (hasSel) sel.clear()
          else setModeRef.current(null)
          break
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [undo, redo, showToast])

  useEffect(() => () => stopRef.current?.(), [])

  // Concert pitches outside the instrument's range are tinted (previewIds) and counted.
  const outOfRange = useMemo(() => {
    const inst = getInstrument(part.instrument)
    const offsets = resolvePartAccidentals(part.measures, part.ties, score.globalKeySig)
    const ids = new Set<string>()
    for (const m of part.measures) for (const e of m.notes) {
      if (e.type !== 'note') continue
      if (e.pitches.some(p => isInRange(spellingToMidi({ step: p.step, octave: p.octave, alter: offsets.get(p.id) ?? 0 }), inst) === 'out')) ids.add(e.id)
    }
    return ids
  }, [part, score.globalKeySig])

  const play = async (target: PlayTarget) => {
    stopRef.current?.()
    if (playing === target) { setPlaying(null); return }
    setPlaying(target)
    stopRef.current = await startPreview({
      score: target !== 'recording' ? score : undefined,
      recording: target !== 'notes' && recording ? recording : undefined,
      recordingStartSec,
      // Like the main transport: with a selection, play just that passage.
      includeNoteIds: selectedEventIds.size ? selectedEventIds : undefined,
      onEnd: () => setPlaying(null),
    })
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div className="flex flex-nowrap items-center gap-1 overflow-x-auto rounded-lg bg-black/25 p-1 [&>*]:shrink-0">
        {grid !== undefined && onGridChange && (
          <div className="flex rounded-md bg-black/30 p-0.5 text-xs" title="Snap grid — re-transcribes (discards edits)">
            {([1, 2] as const).map(g => (
              <button key={g} onClick={() => onGridChange(g)}
                className={cn('rounded px-2 py-1', grid === g ? 'bg-violet-500 text-white' : 'text-white/55 hover:text-white/80')}>
                {g === 1 ? '16ths' : '8ths'}
              </button>
            ))}
          </div>
        )}
        <button
          className={cn(btn, legato ? on : idle)}
          onClick={toggleLegato}
          aria-pressed={legato}
          title="Voice and winds: slur notes heard as one continuous sound. Breaks at a rest or a new attack. Leave off for piano, guitar, and phrase marks."
        >
          Legato
        </button>
        <div className="mx-1 h-5 w-px bg-white/10" />
        <LengthPicker selected={duration} onChange={setDuration} />
        <button className={cn(btn, dotted ? on : idle)} onClick={() => setDotted(d => !d)} title="Dotted (.)">Dot</button>
        <button className={cn(btn, rest ? on : idle)} onClick={() => setRest(r => !r)} title="Enter rests">Rest</button>
        <AccidentalPicker selected={accidental} onChange={setAccidental} />
        <button
          className={cn(btn, selectMode ? on : idle)}
          onClick={() => setMode(selectMode ? null : 'select')}
          title={'Select (S): click or drag a box to select notes · drag them to re-pitch · ↑/↓ half step (⇧ octave) · ⌫ delete · ⌘C/⌘X copy/cut · ⌘A all · Esc clear'}
        >
          <MousePointer2 className="h-3.5 w-3.5" /> Select
        </button>
        {selectMode && selectedNoteIds.size > 0 && (
          <div className="flex items-center gap-1 rounded-md bg-violet-500/15 px-1 ring-1 ring-violet-400/30 animate-in fade-in">
            <span className="px-1 text-[11px] text-violet-200">{selectedNoteIds.size} selected</span>
            <button onClick={selection.deleteSelected} title="Delete selected notes (⌫)"
              className="flex h-6 w-6 items-center justify-center rounded text-violet-200 hover:bg-violet-500/40">
              <Trash2 className="h-3.5 w-3.5" />
            </button>
            {selectedEventIds.size >= 2 && (
              <Popover>
                <PopoverTrigger asChild>
                  <button title="Group selection into a tuplet"
                    className="flex h-6 min-w-6 items-center justify-center rounded px-1 text-[11px] font-semibold text-violet-200 hover:bg-violet-500/40">
                    3
                  </button>
                </PopoverTrigger>
                <PopoverContent side="bottom" align="center" className="w-auto p-1.5">
                  <div className="flex flex-col gap-0.5">
                    {TUPLET_PRESETS.map(({ played, inSpaceOf, label }) => (
                      <button key={label} onClick={() => selection.makeTuplet(played, inSpaceOf)}
                        className="flex items-center justify-between gap-3 rounded-md px-2 py-1 text-xs text-white/70 hover:bg-white/10 hover:text-white">
                        <span className="font-semibold">{played}</span>
                        <span className="text-white/45">{label}</span>
                      </button>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
            )}
          </div>
        )}
        <button className={cn(btn, tieMode ? on : idle)} onClick={() => setMode(tieMode ? null : 'tie')} title="Drag between notes to slur or tie">
          Slur/Tie
        </button>
        <button className={cn(btn, deleteMode ? on : idle)} onClick={() => setMode(deleteMode ? null : 'delete')} title="Click notes to delete">
          <Trash2 className="h-3.5 w-3.5" /> Delete
        </button>
        <div className="mx-1 h-5 w-px bg-white/10" />
        <LeadInRestButton timeSig={score.globalTimeSig} onAdd={addLeadIn} className={cn(btn, idle)} />
        <div
          className="flex items-center rounded-md text-xs text-white/70"
          title={`Move every note an octave. Auto-placed ${autoLabel} to sit comfortably on ${instName}.`}
        >
          <button className={cn(btn, idle, 'px-2')} onClick={() => shiftOctave(-1)} aria-label="Down an octave">−</button>
          <span className="px-0.5 text-white/55">8ve</span>
          <button className={cn(btn, idle, 'px-2')} onClick={() => shiftOctave(1)} aria-label="Up an octave">+</button>
        </div>
        <div className="mx-1 h-5 w-px bg-white/10" />
        <button className={cn(btn, idle)} onClick={undo} title="Undo (⌘Z)"><Undo2 className="h-3.5 w-3.5" /></button>
        <button className={cn(btn, idle)} onClick={redo} title="Redo (⇧⌘Z)"><Redo2 className="h-3.5 w-3.5" /></button>
        <div className="flex-1" />
        {outOfRange.size > 0 && (
          <span className="whitespace-nowrap rounded-full bg-violet-400/15 px-2 py-0.5 text-[11px] text-violet-200 ring-1 ring-violet-400/30"
            title={`${outOfRange.size} note${outOfRange.size === 1 ? '' : 's'} outside the ${instName}'s range`}>
            {outOfRange.size} out of range
          </span>
        )}
      </div>

      {/* min-w-0 lets the staff card's own horizontal scroll engage instead of widening the popup;
          vertical reach is the staff's in-card scroll. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col justify-center overflow-x-hidden overflow-y-auto rounded-xl">
        <StaffCanvas
          partId={part.id}
          instrument={part.instrument}
          measures={part.measures}
          timeSig={score.globalTimeSig}
          keySig={score.globalKeySig}
          clef={part.clef}
          transposedView={transposedView}
          dispatch={dispatch}
          previewIds={outOfRange}
          selectedDuration={duration}
          selectedAccidental={accidental}
          selectedArticulation={null}
          isDotted={dotted}
          isRest={rest}
          ties={part.ties ?? []}
          isTieMode={tieMode}
          isFillMode={false}
          isDeleteMode={deleteMode}
          isBroomMode={false}
          isInsertMode={false}
          isSelectMode={selectMode}
          {...selection.canvasProps}
          onPasteFailed={() => showToast('Not enough space')}
          initialTempo={score.tempo}
        />
      </div>
      <SelectionRubberBand drag={selection.selectionDrag} />
      {toast && createPortal(
        <div key={toast.id} className="pointer-events-none fixed left-1/2 top-4 z-[60] -translate-x-1/2 animate-in fade-in slide-in-from-top-2 duration-200">
          <div className="rounded-full border border-white/15 bg-white/10 px-4 py-1.5 text-xs font-medium text-white/90 shadow-lg backdrop-blur-md">
            {toast.msg}
          </div>
        </div>,
        document.body,
      )}

      <div className="flex items-center gap-1">
        {(['notes', 'recording', 'both'] as const).map(t => {
          const Icon = t === 'notes' ? Music2 : t === 'recording' ? Mic : Headphones
          const label = t === 'notes' ? 'Notes' : t === 'recording' ? 'My recording' : 'Both'
          return (
            <button
              key={t}
              disabled={t !== 'notes' && !recording}
              onClick={() => void play(t)}
              className={cn(btn, playing === t ? on : idle, 'disabled:opacity-30 disabled:pointer-events-none')}
            >
              {playing === t ? <Square className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              <Icon className="h-3.5 w-3.5 opacity-60" /> {label}
            </button>
          )
        })}
      </div>
    </div>
  )
})
