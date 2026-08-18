import type { Score } from '../../types/score'
import type { ScoreAction } from '../../state/actions'
import { effectiveTimeSigAt } from '../beats'
import { findRestViolations } from '../rests'

/**
 * The AI's last line of defence for the rest-grouping invariant.
 *
 * The reducer settles every measure it mutates (`settleMeasure`), so a straight-line sequence of
 * edits is already canonical. This guard exists for the paths that aren't straight lines: the
 * model places something, reverts it, and tries again — and any future action type that forgets to
 * settle would silently leak a bad bar into a batch the user is about to approve.
 *
 * So instead of trusting the reducer, we ASSERT. After the model's edits are folded onto the
 * working score, every bar the batch touched is checked, and a `NORMALIZE_MEASURE` repair is
 * appended for any that came out non-canonical. The repair rides inside the staged batch, so it
 * survives approval, the `previewActions` fold, and undo/redo exactly like the edits it fixes.
 *
 * Repairs are safe to append unconditionally: normalization is duration-invariant and touches only
 * rests, so it can never change what the model composed — only how the silence between it is spelled.
 */

/** A bar the batch wrote to. Keyed `partId|measureId`; use `touchKey` / `parseTouchKey`. */
export type TouchKey = string

export const touchKey = (partId: string, measureId: string): TouchKey => `${partId}|${measureId}`

/**
 * `NORMALIZE_MEASURE` actions for every touched bar that violates the rest rules in `score`.
 * Returns an empty array when everything is already canonical — the overwhelmingly common case,
 * so this costs one normalization pass per touched bar and stages nothing.
 */
export function restRepairActions(score: Score, touched: Iterable<TouchKey>): ScoreAction[] {
  const repairs: ScoreAction[] = []
  for (const key of touched) {
    const sep = key.indexOf('|')
    const partId = key.slice(0, sep)
    const measureId = key.slice(sep + 1)

    const part = score.parts.find(p => p.id === partId)
    if (!part) continue
    const idx = part.measures.findIndex(m => m.id === measureId)
    if (idx === -1) continue
    const measure = part.measures[idx]

    const ts = effectiveTimeSigAt(part.measures, idx, score.globalTimeSig)
    if (findRestViolations(measure.notes, ts, measure.tuplets).length > 0) {
      repairs.push({ type: 'NORMALIZE_MEASURE', partId, measureId })
    }
  }
  return repairs
}
