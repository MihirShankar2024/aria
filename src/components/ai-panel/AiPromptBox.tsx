import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Sparkles, ArrowUp, X, Loader2, RotateCcw, Square, Brain, Pencil, MessageCircle } from 'lucide-react'
import { cn } from '../../lib/utils'
import { QuestionBox } from './QuestionBox'
import type { UiTurn, AiMode } from '../../hooks/useAiAgent'

export interface AiPromptBoxProps {
  turns: UiTurn[]
  onSubmit: (prompt: string, deep: boolean, mode: AiMode) => void | Promise<void>
  pending?: boolean
  error?: string | null
  onAnswer?: (answer: string) => void
  onCancel?: () => void
  onClearChat?: () => void
  /** Reports panel open/closed so docked neighbours (Transcribe) can get out of the way. */
  onOpenChange?: (open: boolean) => void
  className?: string
}

/**
 * The assistant's answer, faded in word by word. Aria's prose is withheld until its final message
 * (mid-work narration never reaches the UI — see useAiAgent), so a summary would otherwise pop in
 * as a finished block; this restores the sense of it arriving without showing any drafts. Only the
 * newest turn animates, so reopening the panel doesn't shimmer the whole transcript.
 */
function RevealText({ text, animate }: { text: string; animate: boolean }) {
  if (!animate) return <>{text}</>
  return (
    <>
      {text.split(/(\s+)/).map((word, i) => (
        <motion.span key={i} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: i * 0.01, duration: 0.18 }}>
          {word}
        </motion.span>
      ))}
    </>
  )
}

/**
 * Floating chat panel for Aria (bottom-right dock, placed by ScoreEditor). Shows the full transcript and inline question boxes
 * from the askUser tool; staged diffs are approved/discarded in the ReviewBar beside this panel.
 * Opaque violet background so it stays readable over white staff backgrounds. Collapses to the
 * "Ask Aria" pill.
 */
export function AiPromptBox({ turns, onSubmit, pending = false, error, onAnswer, onCancel, onClearChat, onOpenChange, className }: AiPromptBoxProps) {
  const [open, setOpen] = useState(false)
  useEffect(() => { onOpenChange?.(open) }, [open, onOpenChange])
  const [value, setValue] = useState('')
  // Deep mode: force Opus + reasoning for composition/analysis. Off by default (auto-routes).
  const [deep, setDeep] = useState(false)
  // Edit (default) stages score changes for approval; Respond reads the score and answers only.
  const [mode, setMode] = useState<AiMode>('edit')
  const taRef = useRef<HTMLTextAreaElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const hasOpenQuestion = turns.some(t => t.question)
  // Only the newest assistant turn reveals word-by-word; older ones render plainly so scrolling or
  // reopening the panel doesn't re-animate the whole transcript.
  const lastAssistantId = turns.filter(t => t.role === 'assistant').at(-1)?.id

  useEffect(() => { if (open) taRef.current?.focus() }, [open])
  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = Math.min(ta.scrollHeight, 120) + 'px'
  }, [value, open])
  // Auto-scroll to the latest turn.
  useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' }) }, [turns])

  const submit = async () => {
    const prompt = value.trim()
    if (!prompt || pending) return
    setValue('')
    await onSubmit(prompt, deep, mode)
  }

  // Opaque dark-violet surface — readable over white staves behind it.
  const surface = 'border border-violet-400/15 bg-[#160a26]/95 backdrop-blur-xl shadow-2xl shadow-black/50'

  return (
    // Positioned by its container (ScoreEditor's bottom-right dock).
    <div className={cn('flex flex-col items-end', className)}>
      <AnimatePresence mode="popLayout">
        {open ? (
          <motion.div
            key="panel"
            initial={{ opacity: 0, y: 16, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 16, scale: 0.97 }}
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            className={cn('flex w-[380px] flex-col overflow-hidden rounded-2xl', surface)}
            style={{ height: 'min(50vh, 560px)' }}
          >
            {/* Header */}
            <div className="flex items-center justify-between border-b border-white/10 px-3 py-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-widest text-white/55">
                <Sparkles className="h-3 w-3 text-violet-400" /> Ask Aria
              </div>
              <div className="flex items-center gap-0.5">
                <button onClick={onClearChat} title="New chat" className="flex h-5 w-5 items-center justify-center rounded-md text-white/40 transition hover:bg-white/10 hover:text-white">
                  <RotateCcw className="h-3 w-3" />
                </button>
                <button onClick={() => setOpen(false)} title="Close" className="flex h-5 w-5 items-center justify-center rounded-md text-white/40 transition hover:bg-white/10 hover:text-white">
                  <X className="h-3 w-3" />
                </button>
              </div>
            </div>

            {/* Transcript */}
            <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto px-3 py-3">
              {turns.length === 0 && (
                <div className="mt-6 text-center text-[12.5px] text-white/35">
                  {mode === 'respond'
                    ? 'Ask about the score — e.g. “what key is bar 12 in?”.'
                    : 'Describe a change — e.g. “add a C major chord in bar 1”.'}
                </div>
              )}
              {turns.map(t => t.role === 'user' ? (
                <div key={t.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-violet-500/85 px-3 py-1.5 text-[12.5px] text-white">{t.text}</div>
                </div>
              ) : (
                <div key={t.id} className="flex flex-col gap-1.5">
                  {t.status === 'working' && !t.question && (
                    <div className="flex items-center gap-2 text-[12.5px] text-white/45">
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                      {/* Derived from the tool calls, not from model prose — see lib/ai/activity.ts. */}
                      <AnimatePresence mode="wait" initial={false}>
                        <motion.span
                          key={t.activity}
                          initial={{ opacity: 0, y: 3 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -3 }}
                          transition={{ duration: 0.15 }}
                        >
                          {t.activity ?? 'Aria is working'}…
                        </motion.span>
                      </AnimatePresence>
                      {onCancel && <button onClick={onCancel} title="Stop" className="ml-auto flex shrink-0 items-center gap-1 rounded-md border border-white/15 px-1.5 py-0.5 text-[11px] text-white/55 hover:text-white"><Square className="h-2.5 w-2.5" /> Stop</button>}
                    </div>
                  )}
                  {t.text && <div className="text-[12.5px] leading-relaxed text-white/80"><RevealText text={t.text} animate={t.id === lastAssistantId} /></div>}
                  {t.status === 'error' && !t.text && <div className="text-[12.5px] text-red-300/80">Something went wrong.</div>}

                  {t.question && onAnswer && <QuestionBox question={t.question} onAnswer={onAnswer} />}

                  {t.staged && !t.applied && t.status !== 'working' && (
                    <div className="text-[11px] text-white/35">
                      Review the highlighted tracks — approve or discard in the review bar.
                    </div>
                  )}
                  {t.applied && <div className={cn('text-[11px] font-medium', t.applied === 'approved' ? 'text-violet-300/80' : 'text-white/35')}>{t.applied === 'approved' ? '✓ Applied' : 'Discarded'}</div>}
                </div>
              ))}
            </div>

            {error && <div className="border-t border-white/10 px-3 py-1.5 text-[11.5px] text-red-300/80">{error}</div>}

            {/* Input */}
            <div className="border-t border-white/10 p-2">
              <div className="rounded-xl border border-white/10 bg-black/25 transition focus-within:border-violet-400/50">
                <textarea
                  ref={taRef}
                  value={value}
                  onChange={e => setValue(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() }
                  }}
                  rows={1}
                  placeholder={hasOpenQuestion ? 'Answer above, or type…' : mode === 'respond' ? 'Ask about the score…' : 'Describe a change…'}
                  className="block w-full resize-none bg-transparent px-3 py-2 text-[13px] text-white placeholder:text-white/30 outline-none"
                />
                <div className="flex items-center justify-between px-2 pb-1.5">
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => setMode(m => (m === 'edit' ? 'respond' : 'edit'))}
                      title="Edit — Aria changes the score (staged for your approval). Respond — Aria reads the score and answers, without editing."
                      className={cn('flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition',
                        mode === 'respond' ? 'bg-violet-500/25 text-violet-200' : 'text-white/30 hover:text-white/55')}
                    >
                      {mode === 'respond' ? <MessageCircle className="h-3 w-3" /> : <Pencil className="h-3 w-3" />} {mode === 'respond' ? 'Respond' : 'Edit'}
                    </button>
                    <button
                      onClick={() => setDeep(d => !d)}
                      title="Deep mode — Opus + reasoning (slower; for composition & analysis). Off = auto."
                      className={cn('flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition',
                        deep ? 'bg-violet-500/25 text-violet-200' : 'text-white/30 hover:text-white/55')}
                    >
                      <Brain className="h-3 w-3" /> {deep ? 'Deep' : 'Auto'}
                    </button>
                  </div>
                  <button
                    onClick={submit}
                    disabled={!value.trim() || pending}
                    title="Send"
                    className={cn('flex h-7 w-7 items-center justify-center rounded-lg transition',
                      value.trim() && !pending ? 'bg-violet-500 text-white hover:bg-violet-400' : 'bg-white/10 text-white/30')}
                  >
                    {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowUp className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        ) : (
          <motion.button
            key="fab"
            layout
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9 }}
            onClick={() => setOpen(true)}
            className={cn('flex items-center gap-2 rounded-full py-2.5 pl-3 pr-4 text-sm font-medium text-white/85 transition hover:text-white', surface)}
          >
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-violet-500">
              <Sparkles className="h-3.5 w-3.5 text-white" />
            </span>
            Ask Aria
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  )
}
