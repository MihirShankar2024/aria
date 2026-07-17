import type Anthropic from '@anthropic-ai/sdk'
import type { Score } from '../../types/score'

/** All this needs of a tool call is what was called and with what — a real `ToolUseBlock` satisfies
 *  it, without tying the ticker (or its fixtures) to the SDK block's other fields. */
export type ActivityCall = Pick<Anthropic.Messages.ToolUseBlock, 'name' | 'input'>

/**
 * One short line describing what the model is doing, derived from the tool calls it just made —
 * NOT from its prose. The chat renders this while a turn is working; the model's own narration is
 * withheld until its final (no-tool) message, so this is the only thing occupying that space.
 * Deterministic by construction: it reports what was actually called, so it can't ramble or
 * second-guess the way generated text does.
 */

// Salience order: a batch that both adds bars and fills them reads as the structural step, since
// that's what happens first and what the user notices on the staff. Lower rank wins.
const GROUPS: { rank: number; tools: Set<string>; label: (bars: string) => string }[] = [
  { rank: 0, tools: new Set(['addPart', 'addPianoPart', 'setPartInstrument']), label: () => 'Adding a part' },
  { rank: 1, tools: new Set(['setTimeSig']), label: () => 'Setting the time signature' },
  { rank: 1, tools: new Set(['setKeySig']), label: () => 'Setting the key signature' },
  { rank: 1, tools: new Set(['setTempo']), label: () => 'Setting the tempo' },
  { rank: 1, tools: new Set(['setTitle']), label: () => 'Setting the title' },
  { rank: 2, tools: new Set(['addMeasures', 'insertMeasures']), label: bars => `Adding ${bars || 'bars'}` },
  { rank: 2, tools: new Set(['removeMeasures']), label: bars => `Removing ${bars || 'bars'}` },
  { rank: 3, tools: new Set(['deleteEvent', 'clearVoice', 'replaceWithRest', 'removeChordNote']), label: bars => bars ? `Clearing ${bars}` : 'Clearing notes' },
  { rank: 4, tools: new Set(['placeNote', 'placeRest', 'addChordNote', 'placeTupletNote', 'createTuplet', 'removeTuplet', 'setEventVoice']), label: bars => bars ? `Writing ${bars}` : 'Writing notes' },
  { rank: 5, tools: new Set(['addSlurOrTie', 'removeTie']), label: bars => bars ? `Adding ties in ${bars}` : 'Adding ties' },
  { rank: 5, tools: new Set(['setArticulation']), label: bars => bars ? `Marking ${bars}` : 'Adding articulations' },
  { rank: 5, tools: new Set(['addMarking']), label: bars => bars ? `Adding markings in ${bars}` : 'Adding markings' },
  { rank: 6, tools: new Set(['analyzeHarmony']), label: () => 'Checking the harmony' },
  { rank: 6, tools: new Set(['findDissonances', 'checkVoiceLeading']), label: () => 'Checking the voice leading' },
  { rank: 6, tools: new Set(['getSoundingTimeline', 'getMeasures', 'listMarkings']), label: () => 'Reading the score' },
]

/** Bar numbers a call touches, from whichever locator the tool uses (`measureId` for per-part edits,
 *  `at`/`start`/`end`/`fromMeasure`/`toMeasure` for structural + read tools). */
function barsOf(input: Record<string, unknown>, byMeasureId: Map<string, number>): number[] {
  const out: number[] = []
  const id = input.measureId
  if (typeof id === 'string') {
    const n = byMeasureId.get(id)
    if (n !== undefined) out.push(n)
  }
  for (const key of ['at', 'start', 'end', 'fromMeasure', 'toMeasure']) {
    const v = input[key]
    if (typeof v === 'number' && Number.isFinite(v)) out.push(v)
  }
  return out
}

/** "bar 5" / "bars 5–8" (en dash). Empty when no bar could be resolved — callers fall back to a
 *  bar-less label rather than printing a bogus number. */
function barRange(bars: number[]): string {
  if (!bars.length) return ''
  const lo = Math.min(...bars)
  const hi = Math.max(...bars)
  return lo === hi ? `bar ${lo}` : `bars ${lo}–${hi}`
}

/**
 * Collapse a whole batch of parallel tool calls into ONE phrase. The model is taught to batch
 * independent edits into a single turn, so a turn is routinely a dozen placeNote calls — listing
 * them would be the wall of text this replaces.
 */
export function describeActivity(blocks: ActivityCall[], score: Score): string {
  if (!blocks.length) return 'Thinking'

  const byMeasureId = new Map<string, number>()
  for (const part of score.parts) for (const m of part.measures) byMeasureId.set(m.id, m.number)

  let best: (typeof GROUPS)[number] | undefined
  const bars: number[] = []
  for (const block of blocks) {
    if (block.name === 'askUser') continue
    const group = GROUPS.find(g => g.tools.has(block.name))
    if (!group) continue
    if (!best || group.rank < best.rank) { best = group; bars.length = 0 }
    if (group.rank === best.rank) bars.push(...barsOf((block.input ?? {}) as Record<string, unknown>, byMeasureId))
  }
  // Unmapped or askUser-only batch: stay generic rather than invent a label for a tool we don't know.
  if (!best) return 'Working'
  return best.label(barRange(bars))
}
