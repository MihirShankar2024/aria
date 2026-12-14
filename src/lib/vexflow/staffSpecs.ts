/**
 * Score → the staves that get engraved, in DISPLAY space.
 *
 * Shared by the editor (which lays every part out as one system) and the print engraver (which
 * stacks the same staves on paper), so both always agree on what is drawn: transposing parts in
 * their written key when the transposed view is on, and a grand staff's two staves notationally
 * linked to the treble's signatures.
 */
import type { Part, Score } from '../../types/score'
import { groupParts } from '../review/reviewDiff'
import { transposeKeySigForDisplay, transposeMeasuresForDisplay } from '../transposition/transpose'
import type { StaffSpec } from './renderer'

/** One drawn staff: what to draw (`spec`, display space) and the part it came from (concert). */
export interface EngravedStaff {
  spec: StaffSpec
  part: Part
}

/** One instrument: a single staff, or a grand staff's treble + bass. */
export interface StaffGroup {
  type: 'single' | 'grand'
  staves: EngravedStaff[]
  /** The instrument key of the group's leading part (key into INSTRUMENT_DB). */
  instrument: string
  /** The part name as the user sees it in the editor. */
  name: string
}

/** Ids of the part's measures that carry a begin-repeat sign (see StaffSpec.repeatBeginIds). */
function repeatBeginIds(part: Part): ReadonlySet<string> | undefined {
  const ids = (part.annotations ?? []).filter(a => a.kind === 'glyph' && a.symbolId === 'sym.repeatBegin').map(a => a.anchor.measureId)
  return ids.length ? new Set(ids) : undefined
}

export function staffGroupsFor(score: Score, transposed: boolean): StaffGroup[] {
  return groupParts(score.parts).map((group): StaffGroup => {
    if (group.type === 'grand') {
      // Piano is never transposed, and its two staves are notationally linked: both take the
      // treble's signatures.
      return {
        type: 'grand',
        instrument: group.treble.instrument,
        name: 'Piano',
        staves: [
          { part: group.treble, spec: { measures: group.treble.measures, keySig: score.globalKeySig, timeSig: score.globalTimeSig, clef: 'treble', isGrand: true, repeatBeginIds: repeatBeginIds(group.treble) } },
          { part: group.bass, spec: { measures: group.bass.measures, keySig: score.globalKeySig, timeSig: score.globalTimeSig, clef: 'bass', isGrand: true, repeatBeginIds: repeatBeginIds(group.bass) } },
        ],
      }
    }
    const { part } = group
    return {
      type: 'single',
      instrument: part.instrument,
      name: part.name,
      staves: [{
        part,
        spec: {
          measures: transposed ? transposeMeasuresForDisplay(part.measures, part.instrument, score.globalKeySig) : part.measures,
          keySig: transposed ? transposeKeySigForDisplay(score.globalKeySig, part.instrument) : score.globalKeySig,
          timeSig: score.globalTimeSig,
          clef: part.clef ?? 'treble',
          isGrand: false,
          repeatBeginIds: repeatBeginIds(part),
        },
      }],
    }
  })
}

/** Every staff of the score, top to bottom, as the layout pass sees it. */
export function buildStaffSpecs(score: Score, transposed: boolean): StaffSpec[] {
  return staffGroupsFor(score, transposed).flatMap(g => g.staves.map(s => s.spec))
}
