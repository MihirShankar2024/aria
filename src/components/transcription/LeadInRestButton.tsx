import { useState } from 'react'
import { IndentIncrease } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Input } from '../ui/input'
import { Button } from '../ui/button'
import { measureCapacity } from '../../lib/beats'
import { cn } from '../../lib/utils'
import type { TimeSig } from '../../types/score'

const chip = 'rounded-md bg-white/8 px-2.5 py-1 text-xs text-white/80 transition hover:bg-violet-500/30 hover:text-white'

/**
 * "Lead-in rest…": the transcription always starts on its first note, so this is how the user puts
 * silence back in front of it (a pickup, or bars of rest). Quick picks plus a free bars + beats
 * entry; beats may be fractional (0.5, 1.25 …) and round to the nearest sixteenth.
 */
export function LeadInRestButton({ timeSig, onAdd, className }: {
  timeSig: TimeSig
  /** Rest length in sixteenth units. */
  onAdd: (units: number) => void
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const [bars, setBars] = useState('')
  const [beats, setBeats] = useState('')

  const unitsPerBeat = 16 / timeSig.beatType
  const unitsPerBar = Math.round(measureCapacity(timeSig) * 4)
  const custom = Math.round((Number(bars) || 0) * unitsPerBar + (Number(beats) || 0) * unitsPerBeat)
  const beatName = timeSig.beatType === 8 ? 'eighth' : timeSig.beatType === 2 ? 'half' : 'beat'

  const add = (units: number) => {
    if (units <= 0) return
    onAdd(units)
    setOpen(false); setBars(''); setBeats('')
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button className={className} title="Add rests before the melody">
          <IndentIncrease className="h-3.5 w-3.5" /> Lead-in rest
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 border-white/15 bg-zinc-900 text-white" align="start">
        <div className="flex flex-col gap-3">
          <div>
            <div className="text-sm font-medium">Add rests before the melody</div>
            <div className="text-[11px] text-white/45">Everything moves later by this much.</div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <button className={chip} onClick={() => add(unitsPerBeat)}>1 {beatName}</button>
            <button className={chip} onClick={() => add(2 * unitsPerBeat)}>2 {beatName}s</button>
            <button className={chip} onClick={() => add(unitsPerBar)}>1 bar</button>
            <button className={chip} onClick={() => add(2 * unitsPerBar)}>2 bars</button>
          </div>
          <div className="flex items-end gap-2">
            <label className="flex flex-1 flex-col gap-1 text-[11px] text-white/55">
              Bars
              <Input type="text" inputMode="numeric" value={bars} placeholder="0"
                onChange={e => setBars(e.target.value.replace(/[^0-9]/g, ''))}
                className="h-8 border-white/15 bg-black/20 text-sm text-white" />
            </label>
            <label className="flex flex-1 flex-col gap-1 text-[11px] text-white/55">
              {beatName === 'beat' ? 'Beats' : `${beatName[0].toUpperCase()}${beatName.slice(1)}s`}
              <Input type="text" inputMode="decimal" value={beats} placeholder="0"
                onChange={e => setBeats(e.target.value.replace(/[^0-9.]/g, ''))}
                onKeyDown={e => { if (e.key === 'Enter') add(custom) }}
                className="h-8 border-white/15 bg-black/20 text-sm text-white" />
            </label>
            <Button size="sm" disabled={custom <= 0} onClick={() => add(custom)}
              className={cn('bg-violet-500 text-white hover:bg-violet-400')}>Add</Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
