import { useEffect, useMemo, useRef, useState } from 'react'
import { Play, Square, Undo2, Redo2, Trash2, Link2, Mic, Music2, Headphones } from 'lucide-react'
import { StaffCanvas } from '../editor/StaffCanvas'
import { LengthPicker, AccidentalPicker } from '../editor/DockPickers'
import { useUndoRedo } from '../../hooks/useUndoRedo'
import { startPreview } from '../../lib/audio/preview'
import { getInstrument, isInRange } from '../../lib/instruments'
import { resolvePartAccidentals } from '../../lib/accidentals'
import { spellingToMidi } from '../../lib/transcription/spell'
import { cn } from '../../lib/utils'
import { planRippleInsert } from '../../lib/transcription/ripple'
import { LeadInRestButton } from './LeadInRestButton'
import type { Accidental, Duration, Score } from '../../types/score'

type PlayTarget = 'notes' | 'recording' | 'both'

const btn = 'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition'
const idle = 'text-white/70 hover:text-white hover:bg-white/10'
const on = 'bg-violet-500/25 text-violet-100'

/**
 * The proposal on a real Aria staff, editable with a compact tool set and its own undo stack
 * (a local `useUndoRedo` over a throwaway score — nothing reaches the main score until Insert).
 * Remounted (via `key`) whenever the transcription is regenerated.
 */
export function ReviewPane({
  initialScore,
  transposedView,
  recording,
  recordingStartSec,
  onChange,
  grid,
  onGridChange,
  autoOctaves,
}: {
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
}) {
  const { score, dispatch, dispatchBatch, undo, redo } = useUndoRedo(initialScore)

  // Lead-in rests: push the whole line later (one undo step), via the same planner as the insert.
  const leadSeq = useRef(0)
  const addLeadIn = (units: number) => {
    leadSeq.current += 1
    const plan = planRippleInsert({ score, partId: score.parts[0].id, measureIndex: 0, gapIndex: 0, events: [], restUnits: units, seed: `lead${leadSeq.current}` })
    if (plan.ok) dispatchBatch(plan.actions)
  }
  const part = score.parts[0]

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
  const [playing, setPlaying] = useState<PlayTarget | null>(null)
  const stopRef = useRef<(() => void) | null>(null)

  useEffect(() => { onChange(score) }, [score, onChange])

  // The dialog owns the keyboard while open (ScoreEditor's handler is suspended), so undo lives here.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      const k = e.key.toLowerCase()
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo() }
      else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo])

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
      onEnd: () => setPlaying(null),
    })
  }

  const exclusive = (set: (v: boolean) => void) => (v: boolean) => { setDeleteMode(false); setTieMode(false); set(v) }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div className="flex flex-nowrap items-center gap-1 overflow-x-auto rounded-lg bg-black/25 p-1 [&>*]:shrink-0">
        {grid !== undefined && onGridChange && (
          <>
            <div className="flex rounded-md bg-black/30 p-0.5 text-xs" title="Snap grid — re-transcribes (discards edits)">
              {([1, 2] as const).map(g => (
                <button key={g} onClick={() => onGridChange(g)}
                  className={cn('rounded px-2 py-1', grid === g ? 'bg-violet-500 text-white' : 'text-white/55 hover:text-white/80')}>
                  {g === 1 ? '16ths' : '8ths'}
                </button>
              ))}
            </div>
            <div className="mx-1 h-5 w-px bg-white/10" />
          </>
        )}
        <LengthPicker selected={duration} onChange={setDuration} />
        <button className={cn(btn, dotted ? on : idle)} onClick={() => setDotted(d => !d)} title="Dotted (.)">Dot</button>
        <button className={cn(btn, rest ? on : idle)} onClick={() => setRest(r => !r)} title="Enter rests">Rest</button>
        <AccidentalPicker selected={accidental} onChange={setAccidental} />
        <button className={cn(btn, tieMode ? on : idle)} onClick={() => exclusive(setTieMode)(!tieMode)} title="Drag between notes to tie">
          <Link2 className="h-3.5 w-3.5" /> Tie
        </button>
        <button className={cn(btn, deleteMode ? on : idle)} onClick={() => exclusive(setDeleteMode)(!deleteMode)} title="Click notes to delete">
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
          initialTempo={score.tempo}
        />
      </div>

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
}
