import { describe, it, expect } from 'vitest'
import { AI_TOOLS, EDIT_TOOLS, READ_ONLY_TOOLS } from './tools'

// Respond mode's whole guarantee is "the model cannot express an edit", and it rests on
// READ_ONLY_TOOLS staying free of anything mutating. That's an easy invariant to break by adding a
// new editing tool and forgetting EDIT_TOOLS, so it's asserted rather than trusted.
describe('READ_ONLY_TOOLS', () => {
  it('contains no mutating tool', () => {
    expect(READ_ONLY_TOOLS.filter(t => EDIT_TOOLS.has(t.name)).map(t => t.name)).toEqual([])
  })

  it('keeps the reads, the analysis ears, and askUser', () => {
    const names = READ_ONLY_TOOLS.map(t => t.name).sort()
    expect(names).toEqual([
      'analyzeHarmony', 'askUser', 'checkVoiceLeading', 'findDissonances',
      'getMeasures', 'getSoundingTimeline', 'listMarkings',
    ])
  })

  it('plus the edit tools accounts for every tool', () => {
    expect(READ_ONLY_TOOLS.length + AI_TOOLS.filter(t => EDIT_TOOLS.has(t.name)).length).toBe(AI_TOOLS.length)
  })

  it('has no EDIT_TOOLS entry that is not a real tool', () => {
    const all = new Set(AI_TOOLS.map(t => t.name))
    expect([...EDIT_TOOLS].filter(n => !all.has(n))).toEqual([])
  })
})
