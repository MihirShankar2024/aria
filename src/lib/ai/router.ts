import type Anthropic from '@anthropic-ai/sdk'

/**
 * Which model + thinking config a prompt should run on.
 *
 * Most edits ("add a C in bar 3", "make bar 2 louder") are direct tool calls that Sonnet handles
 * quickly with no reasoning pass. A minority — composition, harmonization, analysis, "why does this
 * sound…" — benefit from Opus + adaptive thinking. We route by intent so the common case is fast and
 * the hard case stays smart. The user can also force the deep path with the Deep toggle.
 */
export interface ModelRoute {
  model: string
  thinking: Anthropic.Messages.ThinkingConfigParam
  deep: boolean
}

const FAST: ModelRoute = { model: 'claude-sonnet-4-6', thinking: { type: 'disabled' }, deep: false }
const DEEP: ModelRoute = { model: 'claude-opus-4-8', thinking: { type: 'adaptive' }, deep: true }

// Words/phrases that signal open-ended musical reasoning rather than a mechanical edit. Matched
// case-insensitively as substrings, so 'harmoniz' covers harmonize/harmonization/reharmonize etc.
const DEEP_PATTERNS: RegExp[] = [
  /\bcompos/i,
  /harmoniz/i,
  /counterpoint/i,
  /voice[-\s]?lead/i,
  /\banaly[sz]/i,
  /\bwhy\b/i,
  /cadence/i,
  /modulat/i,
  /progression/i,
  /\bmelody\b/i,
  /orchestrat/i,
  /make it sound/i,
  /\bimprove\b/i,
  /\bfix\b/i,
]

/** Route a prompt. `forceDeep` (Deep toggle) always wins. Otherwise classify by keyword. */
export function routeModel(prompt: string, forceDeep = false): ModelRoute {
  if (forceDeep) return DEEP
  return DEEP_PATTERNS.some(re => re.test(prompt)) ? DEEP : FAST
}
