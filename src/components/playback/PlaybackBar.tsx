import { Play, Pause, RotateCcw } from 'lucide-react'
import { Button } from '../ui/button'
import type { Score } from '../../types/score'
import type { PlaybackStatus } from '../../types/audio'

interface PlaybackBarProps {
  score: Score
  status: PlaybackStatus
  onPlay: (score: Score) => void
  onPause: () => void
  onReset: () => void
  /** True when the cursor is already parked at the top of the domain — nothing to rewind to. */
  atStart?: boolean
}

export function PlaybackBar({ score, status, onPlay, onPause, onReset, atStart }: PlaybackBarProps) {
  const isPlaying = status === 'playing'
  const btn = 'h-8 w-8 text-white hover:bg-white/10 disabled:opacity-30'

  return (
    <div className="inline-flex items-center gap-1 px-2 py-2 bg-white/5 backdrop-blur-sm border border-white/10 rounded-xl">
      {/* Play / pause — one toggle. Play starts from wherever the cursor is parked; pause holds it there. */}
      <Button
        variant="ghost"
        size="icon"
        onClick={() => (isPlaying ? onPause() : onPlay(score))}
        className={btn}
        title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
      >
        {isPlaying
          ? <Pause className="h-3.5 w-3.5 fill-white stroke-white" />
          : <Play className="h-3.5 w-3.5 fill-white stroke-white" />}
      </Button>

      {/* Back to start — rewind the cursor to the first note (or first selected note). */}
      <Button
        variant="ghost"
        size="icon"
        onClick={onReset}
        disabled={!isPlaying && atStart}
        className={btn}
        title="Back to start"
      >
        <RotateCcw className="h-3.5 w-3.5 stroke-white" />
      </Button>
    </div>
  )
}
