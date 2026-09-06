import type { Part, Score } from '../../types/score'
import { effectiveTimeSigAt } from '../beats'
import { effectiveKeySig } from '../accidentals'

export type PartGroup =
  | { type: 'single'; part: Part }
  | { type: 'grand'; treble: Part; bass: Part }

export function groupParts(parts: Part[]): PartGroup[] {
  const rendered = new Set<string>()
  const groups: PartGroup[] = []
  for (const part of parts) {
    if (rendered.has(part.id)) continue
    if (part.grandStaffPartnerId) {
      const partner = parts.find(p => p.id === part.grandStaffPartnerId)
      if (partner) {
        rendered.add(part.id)
        rendered.add(partner.id)
        const treble = part.clef === 'treble' ? part : partner
        const bass   = part.clef === 'treble' ? partner : part
        groups.push({ type: 'grand', treble, bass })
        continue
      }
    }
    rendered.add(part.id)
    groups.push({ type: 'single', part })
  }
  return groups
}

/**
 * The review layout for the AI branch view: each live/preview track group categorized so the editor
 * can render originals, gold clones, gold additions, and red deletions side by side. Purely derived —
 * nothing here mutates either score.
 */
export type ReviewEntry =
  | { kind: 'unchanged'; group: PartGroup }                      // live data, rendered normally
  | { kind: 'modified'; original: PartGroup; clone: PartGroup }  // live original + gold preview clone
  | { kind: 'added'; group: PartGroup }                          // from preview score, gold
  | { kind: 'removed'; group: PartGroup }                        // from live score, red

const groupKey = (g: PartGroup) => (g.type === 'grand' ? g.treble.id : g.part.id)

/** The underlying parts of a group (a grand staff is two). */
export const partsOf = (g: PartGroup): Part[] => (g.type === 'grand' ? [g.treble, g.bass] : [g.part])

// A grand-staff pair counts as modified if EITHER half differs. Sig overrides live on measures and
// notes carry articulations/accidentals inline, so serializing the whole part catches everything
// (same approach as computePreviewIds).
const groupJson = (g: PartGroup) =>
  g.type === 'grand' ? JSON.stringify(g.treble) + JSON.stringify(g.bass) : JSON.stringify(g.part)

export function computeTrackReviewPlan(live: Score, preview: Score): ReviewEntry[] {
  const liveGroups = groupParts(live.parts)
  const previewGroups = groupParts(preview.parts)
  const liveByKey = new Map(liveGroups.map(g => [groupKey(g), g]))
  const previewKeys = new Set(previewGroups.map(groupKey))
  // Score-level signature changes live on the Score, not on any part, so `groupJson` can't see them
  // — yet they re-engrave EVERY staff. Treat them as modifying every surviving track so a
  // "transpose to D major" review still shows original-vs-AI clones, not just a ReviewBar chip.
  const globalsRestaff =
    live.globalKeySig.fifths !== preview.globalKeySig.fifths ||
    live.globalKeySig.mode !== preview.globalKeySig.mode ||
    live.globalTimeSig.beats !== preview.globalTimeSig.beats ||
    live.globalTimeSig.beatType !== preview.globalTimeSig.beatType

  // Preview order drives the layout (AI insertions/reorders show where intended); removed groups are
  // spliced back in after their nearest preceding still-present live neighbor.
  const entries: ReviewEntry[] = []
  for (const pg of previewGroups) {
    const lg = liveByKey.get(groupKey(pg))
    if (!lg) entries.push({ kind: 'added', group: pg })
    else if (globalsRestaff || groupJson(lg) !== groupJson(pg)) entries.push({ kind: 'modified', original: lg, clone: pg })
    else entries.push({ kind: 'unchanged', group: lg })
  }
  let anchor = -1   // index in `entries` after which the next removed group belongs
  for (const lg of liveGroups) {
    const key = groupKey(lg)
    if (previewKeys.has(key)) {
      anchor = entries.findIndex(e => groupKey(e.kind === 'modified' ? e.original : e.group) === key)
    } else {
      entries.splice(anchor + 1, 0, { kind: 'removed', group: lg })
      anchor += 1
    }
  }
  return entries
}

/** One pill in the ReviewBar summarizing a non-track change, e.g. "Tempo 120→96 @ m.5". */
export interface GlobalChangeChip { id: string; label: string }

const KEY_NAMES = ['C♭', 'G♭', 'D♭', 'A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯']
const keyName = (fifths: number) => KEY_NAMES[(fifths + 7) % 15] ?? String(fifths)

export function computeGlobalChangeChips(live: Score, preview: Score): GlobalChangeChip[] {
  const chips: GlobalChangeChip[] = []
  const add = (id: string, label: string) => {
    if (!chips.some(c => c.id === id)) chips.push({ id, label })
  }

  if (live.title !== preview.title) add('title', `Title “${live.title}”→“${preview.title}”`)
  if (live.tempo !== preview.tempo) add('tempo', `Tempo ${live.tempo}→${preview.tempo}`)

  const tempoMap = (s: Score) => new Map(s.tempoChanges.map(tc => [tc.measureNumber, tc.tempo]))
  const liveTempo = tempoMap(live), prevTempo = tempoMap(preview)
  for (const n of [...new Set([...liveTempo.keys(), ...prevTempo.keys()])].sort((a, b) => a - b)) {
    const from = liveTempo.get(n), to = prevTempo.get(n)
    if (from === to) continue
    if (to === undefined) add(`tempo:${n}`, `Tempo change removed @ m.${n}`)
    else add(`tempo:${n}`, `Tempo ${from ?? live.tempo}→${to} @ m.${n}`)
  }

  const globalTimeChanged = live.globalTimeSig.beats !== preview.globalTimeSig.beats || live.globalTimeSig.beatType !== preview.globalTimeSig.beatType
  const globalKeyChanged = live.globalKeySig.fifths !== preview.globalKeySig.fifths
  if (globalTimeChanged) {
    add('timesig', `Time ${live.globalTimeSig.beats}/${live.globalTimeSig.beatType}→${preview.globalTimeSig.beats}/${preview.globalTimeSig.beatType}`)
  }
  if (globalKeyChanged) {
    add('keysig', `Key ${keyName(live.globalKeySig.fifths)}→${keyName(preview.globalKeySig.fifths)}`)
  }

  // Per-measure sig overrides: compare the effective value at each measure (matched by id across the
  // live/preview copies of each part — same technique as computePreviewIds), reporting only the first
  // differing measure of each contiguous run. Chips dedupe by id, so identical overrides applied to
  // every part surface once. Skipped when the global sig changed — every measure would differ and the
  // single global chip already tells the story.
  const livePartById = new Map(live.parts.map(p => [p.id, p]))
  for (const pp of preview.parts) {
    const lp = livePartById.get(pp.id)
    if (!lp) continue
    const liveIdxById = new Map(lp.measures.map((m, i) => [m.id, i]))
    let inTimeRun = false, inKeyRun = false
    pp.measures.forEach((m, pIdx) => {
      const lIdx = liveIdxById.get(m.id)
      if (lIdx === undefined) return
      if (!globalTimeChanged) {
        const pt = effectiveTimeSigAt(pp.measures, pIdx, preview.globalTimeSig)
        const lt = effectiveTimeSigAt(lp.measures, lIdx, live.globalTimeSig)
        if (pt.beats !== lt.beats || pt.beatType !== lt.beatType) {
          if (!inTimeRun) add(`timesig:${m.number}`, `Time ${lt.beats}/${lt.beatType}→${pt.beats}/${pt.beatType} @ m.${m.number}`)
          inTimeRun = true
        } else inTimeRun = false
      }
      if (!globalKeyChanged) {
        const pk = effectiveKeySig(pp.measures, pIdx, preview.globalKeySig)
        const lk = effectiveKeySig(lp.measures, lIdx, live.globalKeySig)
        if (pk.fifths !== lk.fifths) {
          if (!inKeyRun) add(`keysig:${m.number}`, `Key ${keyName(lk.fifths)}→${keyName(pk.fifths)} @ m.${m.number}`)
          inKeyRun = true
        } else inKeyRun = false
      }
    })
  }

  const liveLen = Math.max(0, ...live.parts.map(p => p.measures.length))
  const prevLen = Math.max(0, ...preview.parts.map(p => p.measures.length))
  if (prevLen > liveLen) add('measures', `+${prevLen - liveLen} measure${prevLen - liveLen === 1 ? '' : 's'}`)
  if (prevLen < liveLen) add('measures', `−${liveLen - prevLen} measure${liveLen - prevLen === 1 ? '' : 's'}`)

  return chips
}
