import { useState, useCallback, useRef, useMemo } from 'react'
import type Anthropic from '@anthropic-ai/sdk'
import type { Score } from '../types/score'
import type { ScoreAction } from '../state/actions'
import { scoreReducer } from '../state/scoreReducer'
import { fetchClaude } from '../api/claude'
import { SYSTEM_PROMPT, RESPOND_MODE_SUFFIX } from '../lib/ai/systemPrompt'
import { scoreForAi, projectMeasureById, describeNewParts, type AiSelection } from '../lib/ai/serializeForAi'
import { AI_TOOLS, READ_ONLY_TOOLS, EDIT_TOOLS } from '../lib/ai/tools'
import { executeToolCall } from '../lib/ai/executor'
import { routeModel } from '../lib/ai/router'
import { describeActivity } from '../lib/ai/activity'
import { restRepairActions, touchKey, type TouchKey } from '../lib/ai/restGuard'

// Round-trips per prompt. Packed prompts (many edits + an analysis read) can need a lot of steps;
// too low silently truncates the work. Batching independent edits as parallel tool calls (taught in
// the system prompt) keeps this comfortable.
const MAX_ITERATIONS = 20

// Tool calls that change measure structure or meter. Executed before note-entry calls within a turn
// so capacity checks see the intended time signature / measure set (see the loop below).
const STRUCTURE_FIRST = new Set(['setTimeSig', 'setKeySig', 'addMeasures', 'insertMeasures', 'removeMeasures', 'addPart', 'addPianoPart'])

/**
 * What the panel's Edit/Respond toggle selects.
 * - 'edit'    — the full agent: all tools, edits staged for approval. Unchanged behaviour.
 * - 'respond' — read the score and answer. Only READ_ONLY_TOOLS are sent, so an edit is not
 *               something the model declines to do; it is something it cannot express.
 */
export type AiMode = 'edit' | 'respond'

/** A pending in-chat question the model raised via the `askUser` tool. */
export interface PendingQuestion {
  text: string
  options: string[]
  multiSelect: boolean
}

/** One entry in the visible chat transcript. */
export interface UiTurn {
  id: string
  role: 'user' | 'assistant'
  text?: string
  activity?: string                          // live ticker while working (see lib/ai/activity.ts)
  status?: 'working' | 'done' | 'error'
  staged?: { actions: ScoreAction[] }       // edits proposed this turn, awaiting approve
  applied?: 'approved' | 'rejected'
  question?: PendingQuestion                 // shown as an inline QuestionBox
}

/**
 * Return a copy of `messages` with a rolling `cache_control` breakpoint on the last content block of
 * the most recent message. Combined with the breakpoint on the system block, this caches the entire
 * prefix within a prompt's tool loop — each iteration pays full price only for newly appended
 * tool_results. Keeps the canonical `messages` untagged so only two breakpoints exist (≤4 limit).
 */
function withRollingCache(messages: Anthropic.Messages.MessageParam[]): Anthropic.Messages.MessageParam[] {
  if (messages.length === 0) return messages
  const out = messages.slice()
  const last = out[out.length - 1]
  const cc = { type: 'ephemeral' as const }
  if (typeof last.content === 'string') {
    out[out.length - 1] = { ...last, content: [{ type: 'text', text: last.content, cache_control: cc }] }
  } else {
    const blocks = last.content.slice()
    blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: cc } as Anthropic.Messages.ContentBlockParam
    out[out.length - 1] = { ...last, content: blocks }
  }
  return out
}

let uid = 0
const newTurnId = () => `t${uid++}`

/**
 * Client-orchestrated agent loop with a chat surface. Sends the native Score + prompt to Claude,
 * executes tool calls locally through `commands.*` (via the executor), and ACCUMULATES edits against
 * a working score copy (folded through the reducer) so multi-step edits + capacity stay correct;
 * nothing touches the live score until the user approves. The model can pause for a structured
 * answer via the `askUser` tool (rendered inline as a QuestionBox).
 */
export function useAiAgent(dispatchBatch: (actions: ScoreAction[]) => void) {
  const [turns, setTurns] = useState<UiTurn[]>([])
  // Mirror of `turns` for event handlers that must READ current turns without putting side effects
  // inside a setTurns updater (StrictMode double-invokes updaters → a dispatch there would fire twice).
  const turnsRef = useRef<UiTurn[]>([])
  turnsRef.current = turns
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cacheHit, setCacheHit] = useState<number | null>(null)

  const focusRef = useRef<number[] | undefined>(undefined)
  // Cross-prompt model memory: compact TEXT-only prior turns (prompt + final summary).
  const historyRef = useRef<Anthropic.Messages.MessageParam[]>([])
  const cancelledRef = useRef(false)
  // Aborts the in-flight relay request so Stop takes effect immediately instead of after the current
  // hop finishes generating.
  const abortRef = useRef<AbortController | null>(null)
  // Resolver for the awaited askUser answer (set while a question is open).
  const answerResolverRef = useRef<((answer: string) => void) | null>(null)

  const patchTurn = useCallback((id: string, patch: Partial<UiTurn>) => {
    setTurns(ts => ts.map(t => (t.id === id ? { ...t, ...patch } : t)))
  }, [])

  const send = useCallback(async (prompt: string, score: Score, selection: AiSelection, transposedView = false, deep = false, mode: AiMode = 'edit') => {
    setError(null)
    setPending(true)
    cancelledRef.current = false
    const controller = new AbortController()
    abortRef.current = controller
    if (selection.measureNumbers.length) focusRef.current = selection.measureNumbers

    // Pick model + thinking ONCE per prompt and keep it for the whole tool loop (switching model
    // mid-loop would break the prompt cache). Fast: Sonnet, no thinking. Deep: Opus + adaptive.
    const route = routeModel(prompt, deep)

    const asstId = newTurnId()
    setTurns(ts => [...ts, { id: newTurnId(), role: 'user', text: prompt }, { id: asstId, role: 'assistant', status: 'working', activity: 'Reading the score' }])

    // The cached block stays byte-identical in both modes so its breakpoint keeps hitting; respond
    // mode adds a small uncached block AFTER it, which leaves that prefix untouched.
    const system: Anthropic.Messages.TextBlockParam[] = [
      { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
      ...(mode === 'respond' ? [{ type: 'text' as const, text: RESPOND_MODE_SUFFIX }] : []),
    ]
    const messages: Anthropic.Messages.MessageParam[] = [
      ...historyRef.current,
      { role: 'user', content: `Current score (JSON):\n${scoreForAi(score, selection, { focusMeasures: focusRef.current, pitchDisplay: transposedView ? 'written' : 'concert' })}\n\nRequest: ${prompt}` },
    ]

    let working = score
    const stagedActions: ScoreAction[] = []
    // Bars this batch wrote to, re-checked against the rest rules after every tool call and once
    // more before the batch is handed to the user (see lib/ai/restGuard).
    const touched = new Set<TouchKey>()
    let finalText = ''
    let lastStop: string | null = null

    // Park a promise the QuestionBox resolves; the loop awaits the user's answer.
    const ask = (q: PendingQuestion): Promise<string> => {
      patchTurn(asstId, { question: q, status: 'working' })
      return new Promise<string>(resolve => { answerResolverRef.current = resolve })
    }

    try {
      for (let i = 0; i < MAX_ITERATIONS; i++) {
        if (cancelledRef.current) break
        // Deliberately NOT streaming text deltas into the turn. A message's text always precedes its
        // tool_use blocks, so live rendering can't tell an answer from mid-work narration ("that bar's
        // full, let me try…") — by the time the tool calls reveal it was chatter, it's already on
        // screen. The loop discards that text anyway (see the finalText gate below), so showing it
        // means watching drafts destined for the bin. The `activity` ticker fills the space instead.
        const t0 = performance.now()
        const res = await fetchClaude(
          { model: route.model, max_tokens: 8000, thinking: route.thinking, system, messages: withRollingCache(messages), tools: mode === 'respond' ? READ_ONLY_TOOLS : AI_TOOLS },
          undefined,
          controller.signal,
        )
        setCacheHit(res.usage?.cache_read_input_tokens ?? null)
        lastStop = res.stop_reason
        messages.push({ role: 'assistant', content: res.content as Anthropic.Messages.ContentBlockParam[] })

        const iterText = res.content.filter((b): b is Anthropic.Messages.TextBlock => b.type === 'text').map(b => b.text).join('\n').trim()
        // Only the FINAL message's text is the answer. A message that stops on 'tool_use' is still
        // mid-work, so its prose is narration — drop it rather than let it reach the UI. This is the
        // loop's own break condition (below), so "final" needs no separate inference.
        if (iterText && res.stop_reason !== 'tool_use') finalText = iterText

        const toolResults: Anthropic.Messages.ContentBlockParam[] = []
        let stagedThisIter = false
        // Stage STRUCTURAL/meter calls before note-entry calls within a turn, so capacity is always
        // validated against the intended time signature (e.g. "setTimeSig(6,8) then fill" stays 6/8
        // even if the model emits the placeNote calls first). tool_results are keyed by id, so
        // reordering execution doesn't affect how results map back. Array.sort is stable, so same-rank
        // calls keep the model's original order. askUser stays last (it pauses the loop).
        const rank = (name: string) => (STRUCTURE_FIRST.has(name) ? 0 : name === 'askUser' ? 2 : 1)
        const orderedBlocks = res.content
          .filter((b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use')
          .sort((a, b) => rank(a.name) - rank(b.name))
        // Dev-only trace to verify model routing, batching (toolCalls length per iteration), cache
        // hits, and per-hop latency. See the plan's verification section.
        if (import.meta.env.DEV) {
          console.debug('[aria]', {
            iter: i,
            model: res.model,
            thinking: route.thinking.type,
            toolCalls: orderedBlocks.map(b => b.name),
            stop_reason: res.stop_reason,
            ms: Math.round(performance.now() - t0),
            cache_read: res.usage?.cache_read_input_tokens,
            in: res.usage?.input_tokens,
            out: res.usage?.output_tokens,
          })
        }
        for (const block of orderedBlocks) {
          if (block.name === 'askUser') {
            const input = block.input as { question?: string; options?: string[]; multiSelect?: boolean }
            const answer = await ask({ text: input.question ?? 'Choose:', options: input.options ?? [], multiSelect: !!input.multiSelect })
            patchTurn(asstId, { question: undefined })
            toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: answer })
            continue
          }
          // Belt and braces. The editing tools aren't in the request at all in respond mode, so this
          // is unreachable by construction — but staging an action here would silently break the
          // mode's one promise, so it's checked rather than assumed.
          if (mode === 'respond' && EDIT_TOOLS.has(block.name)) {
            toolResults.push({
              type: 'tool_result',
              tool_use_id: block.id,
              is_error: true,
              content: JSON.stringify({ ok: false, reason: 'read_only_mode', detail: 'You are in respond mode and cannot edit the score. Answer the question instead.' }),
            })
            continue
          }
          const outcome = executeToolCall(working, block.name, block.input as Record<string, unknown>, transposedView)
          let resultForModel = outcome.result
          let isError = outcome.isError
          if (!outcome.isError && outcome.actions.length) {
            const before = working
            for (const a of outcome.actions) working = scoreReducer(working, a)

            // The command layer validates against its own view and answers { ok:true, placedId },
            // but several reducer cases re-check and bail (capacity on REPLACE_REST/REPLACE_EVENT,
            // every guard in CREATE_TUPLET/PLACE_TUPLET_NOTE). That divergence used to be invisible:
            // the model was told its edit landed, then anchored later calls to a placedId that never
            // existed — which is how a revert-and-retry turns into confusion. Immer returns the SAME
            // reference when a recipe changed nothing, so an unchanged score means every action was
            // dropped. Report that instead of staging a lie.
            if (working === before) {
              isError = true
              resultForModel = {
                ok: false,
                reason: 'no_effect',
                detail: 'The score is unchanged — the edit was rejected (capacity, or an invalid target/tuplet), or it already matched. Re-read the bar with getMeasures before trying something different; do NOT repeat this call.',
              }
            } else {
              stagedActions.push(...outcome.actions)
              stagedThisIter = true
              const t = block.input as { partId?: string; measureId?: string }
              if (t.partId && t.measureId) touched.add(touchKey(t.partId, t.measureId))
              // Repair NOW, not just at the end: the echo below shows the model this bar's contents,
              // and it must see the canonical form it will actually get, or it reasons about — and
              // builds on top of — a bar that is about to change under it.
              for (const repair of restRepairActions(working, touched)) {
                working = scoreReducer(working, repair)
                stagedActions.push(repair)
              }

              // A part-creating call (addPart/addPianoPart) mints its ids inside the reducer, so the
              // model can't learn them from the command result — and the snapshot is never re-sent.
              // Echo the new staff + its bar ids so the model can write into it in the SAME prompt
              // instead of stalling ("the sax part has no ids yet, re-prompt me").
              const newParts = describeNewParts(before, working, transposedView)
              if (newParts) resultForModel = { ...(outcome.result as object), newParts }
              // Echo the touched bar's resulting content so the model SEES its own edit. The score
              // snapshot is sent only once (first user message); without this, a multi-turn edit sees
              // only terse {ok, placedId} results and re-places into bars it already filled (notes get
              // cloned, the second pass overflows into fresh measures). Note ids in the echo also let
              // later turns anchor markings/articulations/ties without re-reading.
              if (t.partId && t.measureId) {
                const measure = projectMeasureById(working, t.partId, t.measureId, transposedView)
                if (measure) resultForModel = { ...(resultForModel as object), measure }
              }
            }
          }
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(resultForModel), is_error: isError })
        }

        // Stream progress into the turn as the model works: a fresh snapshot of the edits so far
        // (new identity → previewActions memo recomputes → the score repaints purple live) plus a
        // ticker line derived from the calls just executed. Set AFTER execution, so it persists
        // through the next message's generation and the line is never empty.
        // Stays 'working' so the Accept/Cancel buttons don't show until we finish.
        if (orderedBlocks.length || stagedThisIter) {
          patchTurn(asstId, {
            staged: stagedActions.length ? { actions: [...stagedActions] } : undefined,
            activity: describeActivity(orderedBlocks, working),
          })
        }

        if (cancelledRef.current) break
        if (res.stop_reason === 'tool_use' && toolResults.length) {
          messages.push({ role: 'user', content: toolResults })
          continue
        }
        break
      }

      // Final invariant sweep before the batch becomes approvable. The per-call repair above already
      // catches the common case, but this is the one that has to hold: whatever sequence of edits,
      // reverts and retries the model made — including a bar left non-canonical by an interaction
      // between two calls, or by some future action type that forgets to settle — the batch the user
      // approves cannot violate the rest rules. The catch block repeats it, because an abort mid-hop
      // throws past this point and still offers its partial work for approval.
      for (const repair of restRepairActions(working, touched)) {
        working = scoreReducer(working, repair)
        stagedActions.push(repair)
      }

      // Cancelling a parked question (or between hops) breaks the loop without an abort, so this path
      // also has to report a stop rather than claim the work finished.
      const stagedEdit = stagedActions.length ? { actions: stagedActions } : undefined
      const fallback = cancelledRef.current
        ? (stagedEdit ? 'Stopped — here’s what I had so far.' : 'Stopped.')
        : mode === 'respond' ? ''
        : (stagedEdit ? 'Made the requested edits.' : '')
      patchTurn(asstId, { status: 'done', text: finalText || fallback, staged: stagedEdit, question: undefined, activity: undefined })

      if (lastStop === 'refusal') setError('Claude declined this request.')
      else if (lastStop === 'max_tokens') setError('The response was cut off (max tokens). Try a smaller request.')
      else if (lastStop === 'tool_use' && !cancelledRef.current) setError('Stopped early — needed more steps than allowed. Approve what’s staged, then ask me to continue.')

      historyRef.current = [
        ...historyRef.current,
        { role: 'user', content: prompt } as Anthropic.Messages.MessageParam,
        { role: 'assistant', content: finalText || (mode === 'respond' ? '(answered)' : '(made edits)') } as Anthropic.Messages.MessageParam,
      ].slice(-6)
    } catch (err) {
      // Stop aborts the in-flight request, which surfaces here as an AbortError. That's a user action,
      // not a failure: keep the edits already staged so they can still be approved, and show no error.
      if (cancelledRef.current) {
        // Same invariant sweep as the success path — a batch cut short by Stop is still approvable,
        // so it still has to be legal.
        for (const repair of restRepairActions(working, touched)) {
          working = scoreReducer(working, repair)
          stagedActions.push(repair)
        }
        const stagedEdit = stagedActions.length ? { actions: stagedActions } : undefined
        patchTurn(asstId, {
          status: 'done',
          text: finalText || (stagedEdit ? 'Stopped — here’s what I had so far.' : 'Stopped.'),
          staged: stagedEdit,
          question: undefined,
          activity: undefined,
        })
      } else {
        patchTurn(asstId, { status: 'error', text: err instanceof Error ? err.message : 'Something went wrong.', activity: undefined })
        setError(err instanceof Error ? err.message : 'Unknown error')
      }
    } finally {
      abortRef.current = null
      answerResolverRef.current = null
      setPending(false)
    }
  }, [patchTurn])

  /** Resolve the open question (from QuestionBox), continuing the loop. */
  const answerQuestion = useCallback((answer: string) => {
    answerResolverRef.current?.(answer)
    answerResolverRef.current = null
  }, [])

  const cancel = useCallback(() => {
    cancelledRef.current = true
    // Kill the in-flight request. Without this the loop stays parked on `await fetchClaude` until the
    // current hop finishes generating (seconds on a long message), so Stop looks like it does nothing.
    abortRef.current?.abort()
    abortRef.current = null
    answerResolverRef.current?.('(cancelled)')   // unblock a parked question
    answerResolverRef.current = null
  }, [])

  const clearChat = useCallback(() => {
    historyRef.current = []
    focusRef.current = undefined
    setTurns([]); setError(null)
  }, [])

  const approveAll = useCallback(() => {
    // Apply the batch HERE, in the handler body — never inside a setTurns updater. Updater fns must
    // be pure, and StrictMode double-invokes them, so a dispatchBatch there fires twice and the edits
    // land twice (same notes re-appended → clones). Read from turnsRef, guard against re-approve, then
    // mark the turns approved in a pure updater.
    const staged = turnsRef.current.filter(t => t.staged && !t.applied)
    if (!staged.length) return
    dispatchBatch(staged.flatMap(t => t.staged!.actions))
    const ids = new Set(staged.map(t => t.id))
    setTurns(ts => ts.map(t => (ids.has(t.id) ? { ...t, applied: 'approved' } : t)))
  }, [dispatchBatch])

  const discardAll = useCallback(() => {
    setTurns(ts => ts.map(t => (t.staged && !t.applied ? { ...t, applied: 'rejected' } : t)))
  }, [])

  // The staged edits of ALL unresolved turns in order, surfaced so the editor can render them as the
  // pending AI-version review (gold track clones) until the user approves/discards. Each stacked turn
  // is staged against the preview score, so folding the concatenation over the live score is correct.
  // null = nothing pending.
  const previewActions = useMemo<ScoreAction[] | null>(() => {
    const staged = turns.filter(t => t.staged && !t.applied)
    return staged.length ? staged.flatMap(t => t.staged!.actions) : null
  }, [turns])

  return { send, pending, error, turns, cacheHit, approveAll, discardAll, answerQuestion, cancel, clearChat, previewActions }
}
