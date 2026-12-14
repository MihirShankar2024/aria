import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Mic, Upload, Square, Loader2, RotateCcw, Download } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { ReviewPane, type ReviewPaneHandle } from './ReviewPane'
import { useTranscriptionCapture, MAX_SECONDS } from '../../hooks/useTranscriptionCapture'
import { INSTRUMENT_DB, getInstrument } from '../../lib/instruments'
import { transcribe, buildPreviewScore, previewToEvents, previewSlurSpans, legatoTies } from '../../lib/transcription/pipeline'
import { cleanNotes } from '../../lib/transcription/clean'
import { encodeWav } from '../../lib/export/wavEncode'
import { correctToMelodyKey, estimateMelodyKey, keySigForMelody } from '../../lib/transcription/melodyKey'
import type { BeatEvent, EventSlur } from '../../lib/transcription/types'
import { SOURCE_LABELS, type SourceSetting } from '../../lib/transcription/profiles'
import { cn } from '../../lib/utils'
import { isCompound } from '../../lib/rests'
import type { KeySig, Score } from '../../types/score'
import type { PitchEvent } from '../../types/audio'

const seg = 'flex-1 inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition'

/**
 * Sing or upload a melody → proposed notes on an editable staff → "Insert into score", which hands
 * the (edited) melody back as BeatEvents for placement. Stays mounted while closed so a cancelled
 * placement can reopen it with the work intact (`restoreEvents`).
 */
export function TranscriptionDialog({
  open,
  onOpenChange,
  score,
  defaultInstrument,
  transposedView,
  restoreEvents,
  restoreKeySig,
  onClearRestore,
  onApprove,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  score: Score
  defaultInstrument: string
  transposedView: boolean
  /** Set when placement was cancelled: reopen on the review with these notes. */
  restoreEvents: BeatEvent[] | null
  /** Key the restored notes were spelled in, when that is no longer the project key. */
  restoreKeySig: KeySig | null
  onClearRestore: () => void
  /** `slurs` are review-staff curves that are not duration ties, as indices into `events`.
   *  `keySig` is set when the review was respellled into the sung key; it is written on the
   *  measure the notes are inserted into. */
  onApprove: (events: BeatEvent[], slurs?: EventSlur[], keySig?: KeySig) => void
}) {
  const capture = useTranscriptionCapture()
  const [mode, setMode] = useState<'record' | 'upload'>('record')
  const [instrument, setInstrument] = useState(defaultInstrument)
  const [tempoText, setTempoText] = useState(String(score.tempo))
  const [click, setClick] = useState(true)
  const [grid, setGrid] = useState<1 | 2>(1)
  const [source, setSource] = useState<SourceSetting>('auto')
  const [taps, setTaps] = useState<number[]>([])
  const [dragging, setDragging] = useState(false)
  const latest = useRef<Score | null>(null)
  const reviewRef = useRef<ReviewPaneHandle>(null)
  // The key this review was generated in. Adopting the sung key changes the staff without
  // changing this, so Insert can tell a respell from the key the take was first written in.
  const spelledIn = useRef(score.globalKeySig)
  const [reviewKey, setReviewKey] = useState<KeySig | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const tempo = Math.min(300, Math.max(30, Number(tempoText) || score.tempo))
  const clef = getInstrument(instrument).clef
  const settings = { tempo, timeSig: score.globalTimeSig, keySig: score.globalKeySig, grid, range: getInstrument(instrument) }

  // Opening a fresh session picks up the current score's defaults; closing mid-take stops it.
  const { status, stop } = capture
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current && status === 'idle' && !restoreEvents) {
      setInstrument(defaultInstrument); setTempoText(String(score.tempo)); setGrid(1)
    }
    if (!open && wasOpen.current && (status === 'countIn' || status === 'recording')) stop()
    wasOpen.current = open
  }, [open, status, stop, defaultInstrument, score.tempo, restoreEvents])

  // The proposal. Regenerated (and the review remounted) when grid / octave / tempo / instrument change.
  // Adopting the sung key does not: that respells the notes already on the staff.
  const proposal = useMemo(() => {
    if (restoreEvents) {
      const keySig = restoreKeySig ?? settings.keySig
      const preview = buildPreviewScore(restoreEvents, { ...settings, keySig, instrument, clef, seed: 'pv' })
      return { score: preview, startSec: 0, autoOctaves: 0, key: `restore:${keySig.fifths}:${keySig.mode}`, sungKey: sungKeyOf(restoreEvents), legato: legatoTies(restoreEvents, preview) }
    }
    if (capture.status !== 'done' || !capture.result) return null
    const t = transcribe(capture.result.events, capture.result.beatZeroSec, settings)
    // Without a click the typed tempo was only a guess: play the notes back at the decoded tempo so
    // they stay lined up with the recording.
    const playbackTempo = capture.result.beatZeroSec === null ? t.detectedTempo ?? tempo : tempo
    const preview = buildPreviewScore(t.events, { ...settings, tempo: playbackTempo, instrument, clef, seed: 'pv' })
    return {
      score: preview,
      startSec: t.scoreStartSec,
      autoOctaves: t.autoOctaves,
      key: `${grid}:${tempo}:${instrument}:${capture.result.source}`,
      sungKey: sungKeyOf(t.events),
      legato: legatoTies(t.events, preview),
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capture.status, capture.result, restoreEvents, restoreKeySig, grid, tempo, instrument, clef, score.globalTimeSig, score.globalKeySig])

  // Dev-only window into each pipeline stage, for diagnosing transcriptions in the browser.
  useEffect(() => {
    if (!import.meta.env.DEV || !capture.result || restoreEvents) return
    ;(window as unknown as { __ariaTranscription?: unknown }).__ariaTranscription = {
      raw: capture.result.events,
      beatZeroSec: capture.result.beatZeroSec,
      settings,
      clean: cleanNotes(correctToMelodyKey(capture.result.events), { tempo: settings.tempo }),
      result: transcribe(capture.result.events, capture.result.beatZeroSec, settings),
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposal])

  const handleChange = useCallback((s: Score) => {
    latest.current = s
    setReviewKey(prev => prev && sameKey(prev, s.globalKeySig) ? prev : s.globalKeySig)
  }, [])

  // Remember the project key this review was generated in. Only a new proposal (grid, tempo,
  // restore) resets it — adopting the sung key must not, or Insert would lose the respell.
  useEffect(() => { spelledIn.current = score.globalKeySig }, [proposal?.key]) // eslint-disable-line react-hooks/exhaustive-deps

  const tap = () => {
    const now = performance.now()
    const recent = [...taps.filter(t => now - t < 2500), now].slice(-5)
    setTaps(recent)
    if (recent.length >= 2) {
      const gaps = recent.slice(1).map((t, i) => t - recent[i])
      setTempoText(String(Math.round(60000 / (gaps.reduce((a, b) => a + b, 0) / gaps.length))))
    }
  }

  const retake = () => { capture.reset(); latest.current = null; setReviewKey(null); if (restoreEvents) onClearRestore() }
  const insert = () => {
    const s = latest.current ?? proposal?.score
    if (!s) return
    const events = previewToEvents(s)
    if (!events.length) return
    const adopted = sameKey(s.globalKeySig, spelledIn.current) ? undefined : s.globalKeySig
    onApprove(events, previewSlurSpans(s), adopted)
  }

  const changeSource = (s: SourceSetting) => {
    setSource(s)
    if (capture.result && !restoreEvents) capture.redecode(s)
  }
  const sourcePicker = (compact: boolean) => (
    <Select value={source} onValueChange={v => changeSource(v as SourceSetting)}>
      <SelectTrigger className={cn('border-white/15 bg-black/20 text-white', compact ? 'h-8 w-48 text-xs' : 'text-sm')}>
        <SelectValue>
          {source === 'auto' && capture.result ? `Auto · ${SOURCE_LABELS[capture.result.source]}` : SOURCE_LABELS[source]}
        </SelectValue>
      </SelectTrigger>
      <SelectContent className="bg-zinc-900 border-white/15">
        {(Object.keys(SOURCE_LABELS) as SourceSetting[]).map(k => (
          <SelectItem key={k} value={k} className="text-xs text-white/80">{SOURCE_LABELS[k]}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  )

  const busy = capture.status === 'countIn' || capture.status === 'recording' || capture.status === 'processing'
  const view = proposal ? 'review' : busy ? 'capture' : 'setup'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Large flex column (not the default grid): grid items won't shrink below their content, so a
          long take would stretch the popup instead of scrolling inside the staff. */}
      <DialogContent className="flex h-[94vh] w-[94vw] max-w-[94vw] flex-col bg-zinc-900 border-white/15 text-white sm:max-w-[94vw]">
        <DialogHeader>
          <DialogTitle>Transcribe a melody</DialogTitle>
          <DialogDescription className="text-white/50">
            {view === 'review'
              ? 'Check and fix the notes, then insert them into your score.'
              : 'Sing, hum or play a single melody — or upload a recording up to 60 seconds.'}
          </DialogDescription>
        </DialogHeader>

        {view === 'setup' && (
          <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-4">
            <div className="flex rounded-lg bg-black/30 p-0.5">
              <button className={cn(seg, mode === 'record' ? 'bg-violet-500 text-white' : 'text-white/50 hover:text-white/80')} onClick={() => setMode('record')}>
                <Mic className="h-3.5 w-3.5" /> Record
              </button>
              <button className={cn(seg, mode === 'upload' ? 'bg-violet-500 text-white' : 'text-white/50 hover:text-white/80')} onClick={() => setMode('upload')}>
                <Upload className="h-3.5 w-3.5" /> Upload
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
              <label className="flex flex-col gap-1 text-xs text-white/55">
                Transcribe for
                <Select value={instrument} onValueChange={setInstrument}>
                  <SelectTrigger className="border-white/15 bg-black/20 text-sm text-white"><SelectValue /></SelectTrigger>
                  <SelectContent className="bg-zinc-900 border-white/15">
                    {Object.values(INSTRUMENT_DB).map(i => (
                      <SelectItem key={i.key} value={i.key} className="text-xs text-white/80">{i.displayName}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-xs text-white/55">
                Sound source
                {sourcePicker(false)}
              </label>
              <label className="flex flex-col gap-1 text-xs text-white/55">
                Tempo (♩ = bpm)
                <div className="flex gap-1.5">
                  <Input
                    type="text" inputMode="numeric" value={tempoText}
                    onChange={e => setTempoText(e.target.value.replace(/[^0-9]/g, ''))}
                    className="border-white/15 bg-black/20 text-sm text-white"
                  />
                  <Button variant="secondary" size="sm" onClick={tap} title="Tap along to set the tempo">Tap</Button>
                </div>
              </label>
              <div className="flex flex-col gap-1 text-xs text-white/55">
                Meter & key
                <div className="flex h-9 items-center text-sm text-white/80">
                  {score.globalTimeSig.beats}/{score.globalTimeSig.beatType} · from your score
                </div>
              </div>
            </div>

            {mode === 'record' ? (
              <div className="flex flex-col items-center gap-3 py-2">
                <label className="flex items-center gap-2 text-xs text-white/65">
                  <input type="checkbox" checked={click} onChange={e => setClick(e.target.checked)} className="accent-violet-500" />
                  Click track with a one-bar count-in <span className="text-white/35">(use headphones)</span>
                </label>
                <button
                  onClick={() => void capture.record({ tempo, timeSig: score.globalTimeSig, click, source })}
                  className="flex h-16 w-16 items-center justify-center rounded-full bg-rose-500 shadow-lg shadow-rose-500/30 transition hover:bg-rose-400"
                  title="Start recording"
                >
                  <Mic className="h-7 w-7 text-white" />
                </button>
                <span className="text-[11px] text-white/40">Up to {MAX_SECONDS} seconds · stop any time</span>
              </div>
            ) : (
              <div
                onDragOver={e => { e.preventDefault(); setDragging(true) }}
                onDragLeave={() => setDragging(false)}
                onDrop={e => { e.preventDefault(); setDragging(false); const f = e.dataTransfer.files[0]; if (f) void capture.loadFile(f, source) }}
                onClick={() => fileRef.current?.click()}
                className={cn('flex cursor-pointer flex-col items-center gap-2 rounded-xl border border-dashed py-8 text-sm transition',
                  dragging ? 'border-violet-400 bg-violet-500/10 text-white' : 'border-white/20 text-white/55 hover:border-white/35')}
              >
                <Upload className="h-6 w-6" />
                Drop an audio file or click to choose (wav, mp3, m4a — up to {MAX_SECONDS} s)
                <span className="text-[11px] text-white/35">Set the tempo above so the rhythm lines up</span>
                <input ref={fileRef} type="file" accept="audio/*" className="hidden"
                  onChange={e => { const f = e.target.files?.[0]; if (f) void capture.loadFile(f, source); e.target.value = '' }} />
              </div>
            )}
            {capture.error && <p className="text-xs text-rose-300">{capture.error}</p>}
          </div>
        )}

        {view === 'capture' && (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 py-6">
            {capture.status === 'countIn' && (
              <div className="flex gap-2">
                {Array.from({ length: isCompound(score.globalTimeSig) ? score.globalTimeSig.beats / 3 : score.globalTimeSig.beats }, (_, i) => (
                  <span key={i} className={cn('h-3 w-3 rounded-full', i < capture.countInBeat ? 'bg-amber-300' : 'bg-white/15')} />
                ))}
              </div>
            )}
            {capture.status === 'processing' ? (
              <>
                <Loader2 className="h-8 w-8 animate-spin text-violet-300" />
                <div className="h-1.5 w-64 overflow-hidden rounded-full bg-white/10">
                  <div className="h-full bg-violet-400 transition-all" style={{ width: `${Math.round(capture.progress * 100)}%` }} />
                </div>
                <span className="text-xs text-white/50">Listening for notes…</span>
              </>
            ) : (
              <>
                <span className="font-mono text-2xl tabular-nums">
                  {capture.status === 'countIn' ? 'Get ready…' : `0:${String(Math.floor(capture.elapsed)).padStart(2, '0')} / 1:00`}
                </span>
                <div className="h-2 w-64 overflow-hidden rounded-full bg-white/10">
                  <div className="h-full bg-emerald-400 transition-[width] duration-75" style={{ width: `${Math.min(100, capture.level * 400)}%` }} />
                </div>
                <Button onClick={capture.stop} variant="secondary"><Square className="h-4 w-4" /> Stop</Button>
              </>
            )}
          </div>
        )}

        {view === 'review' && proposal && (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
            <ReviewPane
              ref={reviewRef}
              key={proposal.key}
              initialScore={proposal.score}
              transposedView={transposedView}
              recording={restoreEvents ? null : capture.result?.audio ?? null}
              recordingStartSec={proposal.startSec}
              onChange={handleChange}
              grid={restoreEvents ? undefined : grid}
              onGridChange={setGrid}
              autoOctaves={proposal.autoOctaves}
              legatoTies={proposal.legato}
            />
          </div>
        )}

        {view === 'review' && (
          <DialogFooter className="gap-2 sm:justify-between">
            <div className="flex gap-2">
              <Button variant="ghost" onClick={retake} className="text-white/70"><RotateCcw className="h-4 w-4" /> Retake</Button>
              {proposal?.sungKey && !sameKey(proposal.sungKey, reviewKey ?? proposal.score.globalKeySig) && (
                <Button
                  variant="ghost"
                  className="text-white/70"
                  title="Respell these notes in the sung key. The signature is added on the measure where you insert them."
                  onClick={() => reviewRef.current?.adoptKey(proposal.sungKey!)}
                >
                  Use sung key · {formatKey(proposal.sungKey)}
                </Button>
              )}
              {proposal?.sungKey && sameKey(proposal.sungKey, reviewKey ?? proposal.score.globalKeySig) && (
                <span className="self-center px-2 text-xs text-white/40">Sung in {formatKey(proposal.sungKey)}</span>
              )}
              {capture.result && !restoreEvents && (
                <label className="flex items-center gap-2 text-xs text-white/50" title="How notes are told apart depends on the instrument">
                  Heard as {sourcePicker(true)}
                </label>
              )}
              {import.meta.env.DEV && capture.result && !restoreEvents && (
                <Button variant="ghost" onClick={() => saveTake(capture.result!.audio, {
                  beatZeroSec: capture.result!.beatZeroSec, ...settings, range: undefined, instrument, source: capture.result!.source,
                  // what the app proposed vs. what it looks like after your fixes: real-take ground truth for the eval
                  proposed: proposal && compactEvents(previewToEvents(proposal.score)),
                  corrected: compactEvents(previewToEvents(latest.current ?? proposal!.score)),
                })} className="text-white/40">
                  <Download className="h-4 w-4" /> Save take (dev)
                </Button>
              )}
            </div>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => { retake(); onOpenChange(false) }}>Discard</Button>
              <Button onClick={insert} className="bg-violet-500 text-white hover:bg-violet-400">Insert into score →</Button>
            </div>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** Key of the written melody, or null when the take has no clear tonic. */
function sungKeyOf(events: BeatEvent[]): KeySig | null {
  let t = 0
  const pitches: PitchEvent[] = []
  for (const e of events) {
    const midi = e.pitches[0]?.midi
    const d = e.length.den ? e.length.num / e.length.den : 1
    if (midi != null) pitches.push({ midiNote: midi, startTime: t, endTime: t + Math.max(d, 1e-3), amplitude: 1 })
    t += Math.max(d, 1e-3)
  }
  const key = estimateMelodyKey(pitches)
  return key ? keySigForMelody(key) : null
}

const MAJOR_NAMES = ['C♭', 'G♭', 'D♭', 'A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯']
const MINOR_NAMES = ['A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯', 'G♯', 'D♯', 'A♯']
function formatKey(key: KeySig): string {
  const name = (key.mode === 'minor' ? MINOR_NAMES : MAJOR_NAMES)[key.fifths + 7] ?? 'C'
  return `${name} ${key.mode}`
}
const sameKey = (a: KeySig, b: KeySig) => a.fifths === b.fifths && a.mode === b.mode

/** Notes as [onset, length, midi] in 16ths from the preview's start. */
const compactEvents = (events: BeatEvent[]) =>
  events.map(e => [(e.onset.num * 4) / e.onset.den, (e.length.num * 4) / e.length.den, e.pitches[0]?.midi ?? null])

/** Dev: download the take as WAV + its settings, for `run.ts --wav` in scripts/transcription-eval. */
function saveTake(audio: AudioBuffer, meta: object) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const save = (data: BlobPart, type: string, name: string) => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([data], { type }))
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  save(encodeWav([audio.getChannelData(0)], audio.sampleRate) as Uint8Array<ArrayBuffer>, 'audio/wav', `aria-take-${stamp}.wav`)
  save(JSON.stringify(meta, null, 2), 'application/json', `aria-take-${stamp}.json`)
}

