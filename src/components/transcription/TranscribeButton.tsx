import { motion } from 'framer-motion'
import { Mic, X } from 'lucide-react'
import { cn } from '../../lib/utils'

// Same surface as the Ask Aria pill it sits beside.
const surface = 'border border-violet-400/15 bg-[#160a26]/95 backdrop-blur-xl shadow-2xl shadow-black/50'

/**
 * Bottom-right dock pill (left of "Ask Aria") that opens the transcription popup. While a
 * transcription is being placed it becomes the placement hint, with × to go back to the popup.
 */
export function TranscribeButton({ placing, onOpen, onCancelPlacing }: {
  placing: boolean
  onOpen: () => void
  onCancelPlacing: () => void
}) {
  if (placing) {
    return (
      <motion.div
        layout
        initial={{ opacity: 0, scale: 0.9 }}
        animate={{ opacity: 1, scale: 1 }}
        className={cn('flex items-center gap-2 rounded-full py-2 pl-3.5 pr-2 text-sm text-amber-100', surface, 'border-amber-300/30')}
      >
        Click a gap to insert <span className="text-amber-100/45">· Esc to go back</span>
        <button onClick={onCancelPlacing} title="Back to the transcription" className="rounded-full p-1 text-amber-100/70 hover:bg-white/10 hover:text-white">
          <X className="h-3.5 w-3.5" />
        </button>
      </motion.div>
    )
  }
  return (
    <motion.button
      layout
      initial={{ opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1 }}
      onClick={onOpen}
      title="Sing or upload a melody"
      className={cn('flex items-center gap-2 rounded-full py-2.5 pl-3 pr-4 text-sm font-medium text-white/85 transition hover:text-white', surface)}
    >
      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-rose-500">
        <Mic className="h-3.5 w-3.5 text-white" />
      </span>
      Transcribe
    </motion.button>
  )
}
