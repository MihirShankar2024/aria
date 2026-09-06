import { useState } from 'react'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '../ui/dialog'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { EXPORT_FORMATS, exportScore, type ExportFormatId } from '../../lib/export'
import { slugifyTitle } from '../../lib/export/download'
import { PAGE_SIZES, type PageSizeId } from '../../lib/export/pageSize'
import type { Score } from '../../types/score'

/** PDF is not a byte stream we build, so it sits alongside the registry rather than inside it. */
type Choice = ExportFormatId | 'pdf'

const PDF_HINT = 'Opens your browser’s print dialog — choose “Save as PDF” as the destination.'

/**
 * Format picker for File → Export. Mirrors the shape of MuseScore's export dialog: pick a format,
 * confirm the filename, go. The paper-size control appears only for PDF, where it is the one
 * setting that changes the result.
 */
export function ExportDialog({
  score,
  open,
  onOpenChange,
  pageSize,
  onPageSizeChange,
  onPrint,
}: {
  score: Score
  open: boolean
  onOpenChange: (open: boolean) => void
  pageSize: PageSizeId
  onPageSizeChange: (size: PageSizeId) => void
  onPrint: () => void
}) {
  const [choice, setChoice] = useState<Choice>('musicxml')
  const [stem, setStem] = useState('')
  const [error, setError] = useState<string | null>(null)
  // Audio export fetches instrument samples and renders offline, which takes seconds. Without a
  // status line it reads as a hang, so the button reports what it is doing and locks while busy.
  const [busy, setBusy] = useState<string | null>(null)

  // Re-seed the filename from the title each time the dialog OPENS, so a renamed score gets the new
  // name without clobbering an edit the user made while it was open. Adjusting state during render
  // on a prop change (rather than in an effect) is React's documented pattern for this and avoids
  // the extra render pass an effect would cost.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setStem(slugifyTitle(score.title))
      setError(null)
    }
  }

  const confirm = async () => {
    if (choice === 'pdf') {
      onOpenChange(false)
      onPrint()
      return
    }
    setError(null)
    setBusy('Preparing…')
    try {
      await exportScore(score, choice, stem, (stage, ratio) => {
        const label = stage === 'fetching'
          ? `Loading instruments… ${Math.round(ratio * 100)}%`
          : stage === 'rendering' ? 'Rendering audio…' : 'Writing file…'
        setBusy(label)
      })
      onOpenChange(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed.')
    } finally {
      setBusy(null)
    }
  }

  const options: { id: Choice; label: string; hint: string }[] = [
    ...EXPORT_FORMATS.map(f => ({ id: f.id as Choice, label: f.label, hint: f.hint })),
    { id: 'pdf', label: 'PDF', hint: PDF_HINT },
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="bg-zinc-900 border-white/15 text-white sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Export score</DialogTitle>
          <DialogDescription className="text-white/50">
            Nothing is saved to a server — the file is downloaded to this device.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-1.5">
          {options.map(option => (
            <button
              key={option.id}
              type="button"
              disabled={!!busy}
              onClick={() => setChoice(option.id)}
              aria-pressed={choice === option.id}
              className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                choice === option.id
                  ? 'border-white/40 bg-white/10'
                  : 'border-white/10 bg-white/[0.03] hover:bg-white/[0.07]'
              }`}
            >
              <div className="text-sm font-medium">{option.label}</div>
              <div className="text-xs text-white/45">{option.hint}</div>
            </button>
          ))}
        </div>

        {choice === 'pdf' ? (
          <div className="flex items-center gap-2">
            <span className="text-sm text-white/70">Paper</span>
            {(['letter', 'a4'] as PageSizeId[]).map(id => (
              <button
                key={id}
                type="button"
                onClick={() => onPageSizeChange(id)}
                aria-pressed={pageSize === id}
                className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                  pageSize === id
                    ? 'border-white/40 bg-white/10 text-white'
                    : 'border-white/10 bg-white/[0.03] text-white/60 hover:bg-white/[0.07]'
                }`}
              >
                {PAGE_SIZES[id].label}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <span className="text-sm text-white/70">Filename</span>
            <Input
              value={stem}
              onChange={e => setStem(e.target.value)}
              className="h-8 flex-1 bg-white/5 border-white/15 text-white"
            />
            <span className="text-sm text-white/40">
              .{EXPORT_FORMATS.find(f => f.id === choice)?.extension}
            </span>
          </div>
        )}

        {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
        {busy && <p className="text-sm text-white/60" role="status">{busy}</p>}

        <DialogFooter>
          <Button
            variant="ghost"
            disabled={!!busy}
            onClick={() => onOpenChange(false)}
            className="text-white/70 hover:text-white hover:bg-white/10"
          >
            Cancel
          </Button>
          <Button
            onClick={() => { void confirm() }}
            disabled={!!busy}
            className="bg-white text-zinc-900 hover:bg-white/90"
          >
            {busy ? 'Working…' : choice === 'pdf' ? 'Print…' : 'Export'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
