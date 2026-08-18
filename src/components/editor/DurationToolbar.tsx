import type { ReactNode } from 'react'
import { Trash2, Eraser, MousePointer2, Brush, Crosshair, StepForward, Music2, BookOpen, Plus } from 'lucide-react'
import { Toggle } from '../ui/toggle'
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/tooltip'
import { Popover, PopoverTrigger, PopoverContent } from '../ui/popover'
import { PolyrhythmPicker, type TupletSpec } from './PolyrhythmPicker'
import { AnnotationPicker } from './AnnotationPicker'
import type { CatalogEntry } from '../../lib/annotations/catalog'
import { LengthPicker, AccidentalPicker, ArticulationPicker } from './DockPickers'
import { TimeSigPicker } from './TimeSigPicker'
import { KeySigPicker } from './KeySigPicker'
import { TempoPicker } from './TempoPicker'
import type { Duration, Accidental, ArticulationType, TimeSig, KeySig, VoiceNumber } from '../../types/score'
import type { ScoreAction } from '../../state/actions'

// Tuplet ratio presets: `played` notes in the time of `inSpaceOf`.
const TUPLET_PRESETS: { played: number; inSpaceOf: number; label: string }[] = [
  { played: 3, inSpaceOf: 2, label: 'triplet (3:2)' },
  { played: 5, inSpaceOf: 4, label: 'quintuplet (5:4)' },
  { played: 6, inSpaceOf: 4, label: 'sextuplet (6:4)' },
  { played: 7, inSpaceOf: 8, label: 'septuplet (7:8)' },
]

/** Rich hover bubble for a dock tool: bold name, keybind chip, one-line description. */
function DockTip({ name, desc, keys, children }: { name: string; desc: ReactNode; keys?: string | string[]; children: ReactNode }) {
  const keyList = keys ? (Array.isArray(keys) ? keys : [keys]) : []
  return (
    <Tooltip>
      {/* Wrapper span is the trigger so the tooltip's own data-state doesn't
          clobber the toggle's data-[state=on] selected styling. */}
      <TooltipTrigger asChild>
        <span className="inline-flex">{children}</span>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={8} className="max-w-60 px-3 py-2">
        <div className="flex items-center justify-between gap-3">
          <span className="font-semibold text-white">{name}</span>
          {keyList.length > 0 && (
            <span className="flex gap-1 shrink-0">
              {keyList.map(k => (
                <kbd key={k} className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10px] text-white/70">{k}</kbd>
              ))}
            </span>
          )}
        </div>
        <div className="mt-0.5 text-[11px] leading-snug text-white/55">{desc}</div>
      </TooltipContent>
    </Tooltip>
  )
}

const TOGGLE_ITEM_CLASS =
  'h-8 px-2.5 text-xs font-medium text-white/50 rounded-md ' +
  'hover:text-white hover:bg-white/10 ' +
  'data-[state=on]:text-white data-[state=on]:bg-violet-500/25'

const TOOLBAR_BTN_CLASS =
  'h-8 px-2.5 text-xs font-medium text-white/50 rounded-md ' +
  'hover:text-white hover:bg-white/10 transition-colors'

interface DurationToolbarProps {
  selectedDuration: Duration
  onDurationChange: (d: Duration) => void
  isDotted: boolean
  onDottedChange: (v: boolean) => void
  isRest: boolean
  onRestChange: (v: boolean) => void
  tupletEntry: boolean
  onTupletEntryChange: (v: boolean) => void
  tupletSpec: TupletSpec
  onTupletSpecChange: (s: TupletSpec) => void
  annotationEntry: boolean
  onAnnotationEntryChange: (v: boolean) => void
  onAnnotationPick: (entry: CatalogEntry) => void
  onAddMeasureNumbers: (every: number, start: number) => void
  activeVoice: VoiceNumber
  onActiveVoiceChange: (v: VoiceNumber) => void
  selectedAccidental: Accidental
  onAccidentalChange: (a: Accidental) => void
  selectedArticulation: ArticulationType | null
  onArticulationChange: (a: ArticulationType | null) => void
  isTieMode: boolean
  onTieModeChange: (v: boolean) => void
  isFillMode: boolean
  onFillModeChange: (v: boolean) => void
  isDeleteMode: boolean
  onDeleteModeChange: (v: boolean) => void
  isBroomMode: boolean
  onBroomModeChange: (v: boolean) => void
  isInsertMode: boolean
  onInsertModeChange: (v: boolean) => void
  isSelectMode: boolean
  onSelectModeChange: (v: boolean) => void
  isSharpshooterMode: boolean
  onSharpshooterModeChange: (v: boolean) => void
  advanceOnPlace: boolean
  onAdvanceOnPlaceChange: (v: boolean) => void
  transposedView: boolean
  onTransposedViewChange: (v: boolean) => void
  pageView: boolean
  onPageViewChange: (v: boolean) => void
  selectedNoteCount: number
  onDeleteSelected: () => void
  onMakeTuplet: (played: number, inSpaceOf: number) => void
  hasPendingRests: boolean
  onCollapseRests: () => void
  // Score-level props for pickers
  globalTimeSig: TimeSig
  globalKeySig: KeySig
  initialTempo: number
  measureCount: number
  dispatch: (action: ScoreAction) => void
}

export function DurationToolbar({
  selectedDuration,
  onDurationChange,
  isDotted,
  onDottedChange,
  isRest,
  onRestChange,
  tupletEntry,
  onTupletEntryChange,
  tupletSpec,
  onTupletSpecChange,
  annotationEntry,
  onAnnotationEntryChange,
  onAnnotationPick,
  onAddMeasureNumbers,
  activeVoice,
  onActiveVoiceChange,
  selectedAccidental,
  onAccidentalChange,
  selectedArticulation,
  onArticulationChange,
  isTieMode,
  onTieModeChange,
  isFillMode,
  onFillModeChange,
  isDeleteMode,
  onDeleteModeChange,
  isBroomMode,
  onBroomModeChange,
  isInsertMode,
  onInsertModeChange,
  isSelectMode,
  onSelectModeChange,
  isSharpshooterMode,
  onSharpshooterModeChange,
  advanceOnPlace,
  onAdvanceOnPlaceChange,
  transposedView,
  onTransposedViewChange,
  pageView,
  onPageViewChange,
  selectedNoteCount,
  onDeleteSelected,
  onMakeTuplet,
  hasPendingRests,
  onCollapseRests,
  globalTimeSig,
  globalKeySig,
  initialTempo,
  measureCount,
  dispatch,
}: DurationToolbarProps) {
  return (
    <div className="flex items-center flex-wrap gap-1.5">
      <div className="inline-flex items-center gap-1.5 px-2.5 py-2 bg-white/5 backdrop-blur-sm border border-white/10 rounded-xl">
        {/* Note length — one button that hovers open to the value choices */}
        <LengthPicker selected={selectedDuration} onChange={onDurationChange} />

        <div className="w-px h-5 bg-white/15" />

        {/* Rest mode — its own thing */}
        <DockTip name="Rest" desc="Place rests instead of notes." keys="Space">
          <Toggle pressed={isRest} onPressedChange={onRestChange} className={TOGGLE_ITEM_CLASS + ' font-serif'}>𝄽</Toggle>
        </DockTip>

        {/* Polyrhythm entry — hover for the ratio panel (which carries its own description),
            click to arm. The next notes flow into a reserved tuplet of the chosen ratio. */}
        <PolyrhythmPicker
          current={tupletSpec}
          onChange={onTupletSpecChange}
          onConfirm={spec => { onTupletSpecChange(spec); onTupletEntryChange(true) }}
        >
          <Toggle
            pressed={tupletEntry}
            onPressedChange={onTupletEntryChange}
            className={TOGGLE_ITEM_CLASS + ' font-mono tabular-nums data-[state=on]:bg-violet-500/25 data-[state=on]:text-violet-300'}
          >
            <span>{tupletSpec.played}</span>
            <span className="text-[9px] text-white/40 ml-0.5">:{tupletSpec.inSpaceOf}</span>
          </Toggle>
        </PolyrhythmPicker>

        {/* Dotted — augmentation dot, sits with rests + polyrhythm */}
        <DockTip name="Dotted" desc="Add an augmentation dot (×1.5 duration)." keys="D">
          <Toggle pressed={isDotted} onPressedChange={onDottedChange} className={TOGGLE_ITEM_CLASS}>·</Toggle>
        </DockTip>

        {/* Annotations — hover for the multi-slide panel (dynamics / ornaments / symbols / text),
            click an entry to arm, then click the score to spawn the mark. */}
        <AnnotationPicker onPick={onAnnotationPick} onAddMeasureNumbers={onAddMeasureNumbers}>
          <Toggle
            pressed={annotationEntry}
            onPressedChange={onAnnotationEntryChange}
            className={TOGGLE_ITEM_CLASS + ' data-[state=on]:bg-violet-500/25 data-[state=on]:text-violet-300'}
            aria-label="Annotations"
          >
            <Plus className="h-4 w-4" />
          </Toggle>
        </AnnotationPicker>

        <div className="w-px h-5 bg-white/15" />

        {/* Accidentals — one button that hovers open to the accidental choices */}
        <AccidentalPicker selected={selectedAccidental} onChange={onAccidentalChange} />

        {/* Articulations — sticky picker; applies to a whole event (chord/voice at a beat) */}
        <ArticulationPicker selected={selectedArticulation} onChange={onArticulationChange} />

        <div className="w-px h-5 bg-white/15" />

        {/* Voice — voice 1 stems up, voice 2 stems down */}
        <ToggleGroup
          type="single"
          value={String(activeVoice)}
          onValueChange={(v) => { if (v) onActiveVoiceChange(Number(v) as VoiceNumber) }}
          className="gap-0.5"
        >
          <DockTip name="Voice 1" desc="Active voice — stems up." keys="V">
            <ToggleGroupItem value="1" className={TOGGLE_ITEM_CLASS}>V1</ToggleGroupItem>
          </DockTip>
          <DockTip name="Voice 2" desc="Active voice — stems down. Hold Alt/Option while placing to drop into voice 2." keys="V">
            <ToggleGroupItem value="2" className={TOGGLE_ITEM_CLASS}>V2</ToggleGroupItem>
          </DockTip>
        </ToggleGroup>
      </div>

      {/* Modes bubble */}
      <div className="inline-flex items-center gap-1.5 px-2.5 py-2 bg-white/5 backdrop-blur-sm border border-white/10 rounded-xl">
        {/* Tie / slur */}
        <DockTip name="Tie / slur" desc="Drag between two notes to connect them with a tie or slur." keys="T">
          <Toggle pressed={isTieMode} onPressedChange={onTieModeChange} className={TOGGLE_ITEM_CLASS + ' text-base'}>
            ⌒
          </Toggle>
        </DockTip>

        <div className="w-px h-5 bg-white/15" />

        {/* Insert before/between — drop a V marker, build notes in the scratch staff */}
        <DockTip name="Insert" desc="Click a gap to insert notes before or between existing ones, build in the scratch staff, then confirm with ✓." keys="I">
          <Toggle pressed={isInsertMode} onPressedChange={onInsertModeChange} className={TOGGLE_ITEM_CLASS + ' text-base'}>
            ⌄
          </Toggle>
        </DockTip>

        <div className="w-px h-5 bg-white/15" />

        {/* Fill rests */}
        <DockTip name="Fill rests" desc="Click a measure to pad it out to full with rests.">
          <Toggle pressed={isFillMode} onPressedChange={onFillModeChange} className={TOGGLE_ITEM_CLASS}>
            𝄽+
          </Toggle>
        </DockTip>

        <div className="w-px h-5 bg-white/15" />

        {/* Select */}
        <div className="relative">
          <DockTip
            name="Select"
            keys="S"
            desc={
              <>
                Drag a box to select notes. Esc to clear.
                <ul className="mt-1 space-y-0.5 list-none">
                  <li>Drag selection to reposition notes</li>
                  <li>↑ / ↓ to shift pitch by a step</li>
                  <li>Ctrl+C / Ctrl+X to copy / cut</li>
                </ul>
              </>
            }
          >
            <Toggle
              pressed={isSelectMode}
              onPressedChange={onSelectModeChange}
              className={TOGGLE_ITEM_CLASS + ' data-[state=on]:bg-violet-500/25 data-[state=on]:text-violet-300'}
            >
              <MousePointer2 className="h-3.5 w-3.5" />
            </Toggle>
          </DockTip>
          {isSelectMode && selectedNoteCount > 0 && (
            <div className="absolute left-1/2 -translate-x-1/2 top-full mt-1 z-30 flex items-center gap-1 animate-in fade-in">
              <button
                onClick={onDeleteSelected}
                title="Delete selected notes"
                className="flex h-6 w-6 items-center justify-center rounded-md bg-violet-500/30 text-violet-200 hover:bg-violet-500/50 ring-1 ring-violet-400/50"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
              {selectedNoteCount >= 2 && (
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      title="Group selection into a tuplet"
                      className="flex h-6 min-w-6 items-center justify-center rounded-md bg-violet-500/30 px-1 text-[11px] font-semibold text-violet-200 hover:bg-violet-500/50 ring-1 ring-violet-400/50"
                    >
                      3
                    </button>
                  </PopoverTrigger>
                  <PopoverContent side="bottom" align="center" className="w-auto p-1.5">
                    <div className="flex flex-col gap-0.5">
                      {TUPLET_PRESETS.map(({ played, inSpaceOf, label }) => (
                        <button
                          key={label}
                          onClick={() => onMakeTuplet(played, inSpaceOf)}
                          className="flex items-center justify-between gap-3 rounded-md px-2 py-1 text-xs text-white/70 hover:bg-white/10 hover:text-white"
                        >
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
        </div>

        <div className="w-px h-5 bg-white/15" />

        {/* Sharpshooter — move slur/tie handles + accidental/dot glyph handles */}
        <DockTip name="Sharpshooter" desc="Drag handles to reshape slurs/ties and reposition accidentals and dots." keys="Tab">
          <Toggle
            pressed={isSharpshooterMode}
            onPressedChange={onSharpshooterModeChange}
            className={TOGGLE_ITEM_CLASS + ' data-[state=on]:bg-violet-500/25 data-[state=on]:text-violet-300'}
          >
            <Crosshair className="h-3.5 w-3.5" />
          </Toggle>
        </DockTip>

        <div className="w-px h-5 bg-white/15" />

        {/* Erase */}
        <div className="relative">
          <DockTip name="Erase" keys="⌦" desc="Drag over notes to delete them.">
            <Toggle
              pressed={isDeleteMode}
              onPressedChange={onDeleteModeChange}
              className={TOGGLE_ITEM_CLASS + ' data-[state=on]:bg-red-500/25 data-[state=on]:text-red-300'}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Toggle>
          </DockTip>
          {hasPendingRests && (
            <button
              onClick={onCollapseRests}
              title="Remove rests — collapse the red rests (Shift+Tab)"
              className="absolute left-1/2 -translate-x-1/2 top-full mt-1 z-30 flex h-6 w-6 items-center justify-center rounded-md bg-red-500/30 text-red-200 hover:bg-red-500/50 ring-1 ring-red-400/50 animate-in fade-in"
            >
              <Eraser className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Broom — sweep away slurs, accidentals and dots */}
        <DockTip name="Broom" desc="Drag over slurs, accidentals, dots, key signatures, time signatures, or tempo markings to sweep them away (notes stay). " keys="B">
          <Toggle
            pressed={isBroomMode}
            onPressedChange={onBroomModeChange}
            className={TOGGLE_ITEM_CLASS + ' data-[state=on]:bg-amber-500/25 data-[state=on]:text-amber-300'}
          >
            <Brush className="h-3.5 w-3.5" />
          </Toggle>
        </DockTip>
      </div>

      {/* Notation controls */}
      <div className="inline-flex items-center gap-1 px-2.5 py-2 bg-white/5 backdrop-blur-sm border border-white/10 rounded-xl">
        <TimeSigPicker current={globalTimeSig} measureCount={measureCount} dispatch={dispatch}>
          <button className={TOOLBAR_BTN_CLASS} title="Time signature">
            <span className="font-mono">{globalTimeSig.beats}/{globalTimeSig.beatType}</span>
          </button>
        </TimeSigPicker>

        <div className="w-px h-5 bg-white/15" />

        <KeySigPicker current={globalKeySig} measureCount={measureCount} dispatch={dispatch}>
          <button className={TOOLBAR_BTN_CLASS} title="Key signature">
            <span className="font-medium">{keySigLabel(globalKeySig)}</span>
          </button>
        </KeySigPicker>

        <div className="w-px h-5 bg-white/15" />

        <TempoPicker initialTempo={initialTempo} measureCount={measureCount} dispatch={dispatch}>
          <button className={TOOLBAR_BTN_CLASS} title="Tempo">
            <span className="font-mono">♩={initialTempo}</span>
          </button>
        </TempoPicker>
      </div>

      {/* Auto-advance — keyboard placement cursor behaviour, its own bubble on the right */}
      <div className="inline-flex items-center px-2.5 py-2 bg-white/5 backdrop-blur-sm border border-white/10 rounded-xl">
        <DockTip
          name="Auto-advance"
          desc="After placing a note with the keyboard, skip the cursor to the next beat. Turn off to stay on the note you just placed. Only works while you're locked onto a note (use the ← / → arrows to lock on)."
        >
          <Toggle
            pressed={advanceOnPlace}
            onPressedChange={onAdvanceOnPlaceChange}
            className={TOGGLE_ITEM_CLASS + ' data-[state=on]:bg-violet-500/25 data-[state=on]:text-violet-300'}
          >
            <StepForward className="h-3.5 w-3.5" />
          </Toggle>
        </DockTip>
        <DockTip
          name="Transposed parts"
          desc="Show each part in its written/transposed key (e.g. Bb trumpet up a tone). Turn off for concert pitch — all parts in the same key."
        >
          <Toggle
            pressed={transposedView}
            onPressedChange={onTransposedViewChange}
            className={TOGGLE_ITEM_CLASS + ' ml-1 data-[state=on]:bg-violet-500/25 data-[state=on]:text-violet-300'}
          >
            <Music2 className="h-3.5 w-3.5" />
          </Toggle>
        </DockTip>
        <DockTip
          name="Page view"
          desc="Wrap the score onto pages instead of one endless scrolling line. Each page holds one full stack of instruments — as many measures as fit across the width — and the music continues on the next page below. Turn off to go back to scrolling right."
        >
          <Toggle
            pressed={pageView}
            onPressedChange={onPageViewChange}
            className={TOGGLE_ITEM_CLASS + ' ml-1 data-[state=on]:bg-violet-500/25 data-[state=on]:text-violet-300'}
          >
            <BookOpen className="h-3.5 w-3.5" />
          </Toggle>
        </DockTip>
      </div>
    </div>
  )
}

function keySigLabel(keySig: KeySig): string {
  const NAMES = ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯']
  const name = NAMES[(keySig.fifths + 7) % 15] ?? 'C'
  return `${name} ${keySig.mode === 'minor' ? 'm' : ''}`
}
