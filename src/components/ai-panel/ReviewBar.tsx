import { motion } from 'framer-motion'
import { Sparkles, Check } from 'lucide-react'
import { cn } from '../../lib/utils'
import type { GlobalChangeChip } from '../../lib/review/reviewDiff'

export interface ReviewBarProps {
  /** Non-track changes (tempo/time/key/title) summarized as pills. */
  chips: GlobalChangeChip[]
  /** Which version the transport plays. */
  target: 'original' | 'ai'
  onTargetChange: (target: 'original' | 'ai') => void
  onApprove: () => void
  onDiscard: () => void
  /** True while a turn is still streaming — the diff is growing, so approve/discard wait. */
  busy?: boolean
}

/**
 * The single approve/discard surface for a pending AI review (bottom-right, beside Ask Aria).
 * Original/AI picks which version the main play button audits; Approve applies every staged
 * turn as one undo entry, Discard reverts the score to exactly what it was.
 */
export function ReviewBar({ chips, target, onTargetChange, onApprove, onDiscard, busy = false }: ReviewBarProps) {
  // Same opaque dark-violet surface as AiPromptBox — readable over white staves behind it.
  const surface = 'border border-violet-400/15 bg-[#160a26]/95 backdrop-blur-xl shadow-2xl shadow-black/50'
  const segment = 'whitespace-nowrap rounded-md px-2.5 py-1 text-[11px] font-medium transition'

  return (
    <motion.div
      initial={{ opacity: 0, y: 16, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: 'spring', stiffness: 420, damping: 32 }}
      // Matches the Ask Aria panel's width (w-95) and sits just left of it: 380px panel + right-5 + gap.
      className={cn('fixed bottom-5 right-104 z-50 flex w-95 flex-col gap-2 rounded-2xl p-3', surface)}
    >
      <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-widest text-white/55">
        <Sparkles className="h-3 w-3 text-amber-300" /> AI suggestion
      </div>

      {chips.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {chips.map(c => (
            <span key={c.id} className="rounded-full bg-amber-400/12 px-2 py-0.5 text-[11px] text-amber-200 ring-1 ring-amber-400/30">
              {c.label}
            </span>
          ))}
        </div>
      )}

      <div className="flex items-center gap-2">
        {/* Which version the main play button audits. */}
        <div className="flex rounded-lg bg-black/25 p-0.5">
          <button
            onClick={() => onTargetChange('original')}
            title="Play the score as it is now"
            className={cn(segment, target === 'original' ? 'bg-violet-500 text-white' : 'text-white/45 hover:text-white/70')}
          >
            Original
          </button>
          <button
            onClick={() => onTargetChange('ai')}
            title="Play the score with the AI's changes"
            className={cn(segment, target === 'ai' ? 'bg-amber-400/90 text-black' : 'text-white/45 hover:text-white/70')}
          >
            AI version
          </button>
        </div>
        <div className="flex-1" />
        <button
          onClick={onDiscard}
          disabled={busy}
          className="rounded-lg border border-white/15 bg-white/5 px-2.5 py-1.5 text-[12px] font-medium text-white/60 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
        >
          Discard
        </button>
        <button
          onClick={onApprove}
          disabled={busy}
          className="flex items-center gap-1.5 rounded-lg bg-violet-500 px-2.5 py-1.5 text-[12px] font-medium text-white transition hover:bg-violet-400 disabled:opacity-40"
        >
          <Check className="h-3.5 w-3.5" /> Approve
        </button>
      </div>
    </motion.div>
  )
}
