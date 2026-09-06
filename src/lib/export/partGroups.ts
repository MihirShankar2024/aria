/**
 * Grouping `Part`s into INSTRUMENTS for export.
 *
 * A grand staff is stored as two linked `Part`s (piano treble + piano bass) because the editor
 * treats each staff as an independently editable strip. Every export format, though, wants one
 * instrument: MusicXML needs a single `<score-part>` with `<staves>2</staves>`, and MIDI needs one
 * track — otherwise a piano opens as two unrelated players.
 *
 * The document-earlier part of a pair leads the group; its partner follows as staff 2.
 */
import type { Score, Part } from '../../types/score'

export function instrumentGroups(score: Score): Part[][] {
  const groups: Part[][] = []
  const claimed = new Set<string>()
  for (const part of score.parts) {
    if (claimed.has(part.id)) continue
    claimed.add(part.id)
    const group = [part]
    const partner = part.grandStaffPartnerId
      ? score.parts.find(p => p.id === part.grandStaffPartnerId)
      : undefined
    if (partner && !claimed.has(partner.id)) {
      claimed.add(partner.id)
      group.push(partner)
    }
    groups.push(group)
  }
  return groups
}
