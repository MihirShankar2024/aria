import { useRef, useState } from 'react'
import { FileMusic } from 'lucide-react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
  DropdownMenuShortcut, DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { exportScore, parseNative } from '../../lib/export'
import { ARIA_FILE_EXT } from '../../lib/export/native'
import type { ScoreAction } from '../../state/actions'
import type { Score } from '../../types/score'

/**
 * File menu — Open / Save / Export / Print.
 *
 * Deliberately self-contained: it owns its own file input and menu state so the toolbar's props
 * interface does not grow another five entries. The only things it needs from outside are the score
 * to write, a dispatch to load one back, and the two actions that belong to other components
 * (the export dialog and the print flow).
 */
export function FileMenu({
  score,
  dispatch,
  onExport,
  onPrint,
}: {
  score: Score
  dispatch: (action: ScoreAction) => void
  onExport: () => void
  onPrint: () => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)

  const save = async () => {
    try {
      await exportScore(score, 'aria')
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save.')
    }
  }

  const openFile = async (file: File) => {
    try {
      dispatch({ type: 'LOAD_SCORE', score: parseNative(await file.text()) })
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open that file.')
    }
  }

  return (
    <div className="inline-flex items-center px-3 py-2 bg-white/5 backdrop-blur-sm border border-white/10 rounded-xl">
      <input
        ref={inputRef}
        type="file"
        accept={`.${ARIA_FILE_EXT},application/json`}
        className="hidden"
        onChange={e => {
          const file = e.target.files?.[0]
          // Reset first, so re-picking the SAME file still fires a change event.
          e.target.value = ''
          if (file) void openFile(file)
        }}
      />

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md text-sm font-medium text-white/80 hover:text-white hover:bg-white/10 transition-colors"
            title="File"
          >
            <FileMusic className="h-4 w-4" />
            File
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="start"
          sideOffset={8}
          className="bg-zinc-900 border-white/15 text-white"
        >
          <DropdownMenuItem onSelect={() => inputRef.current?.click()}>
            Open…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { void save() }}>
            Save
            <DropdownMenuShortcut>⌘S</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator className="bg-white/10" />
          <DropdownMenuItem onSelect={onExport}>
            Export…
            <DropdownMenuShortcut>⌘E</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onPrint}>
            Print / PDF…
            <DropdownMenuShortcut>⌘P</DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {error && (
        <span className="ml-2 max-w-64 truncate text-xs text-red-400" role="alert" title={error}>{error}</span>
      )}
    </div>
  )
}
