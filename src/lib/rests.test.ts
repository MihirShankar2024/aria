import { describe, it, expect } from 'vitest'
import type { NoteEvent, TimeSig } from '../types/score'
import { normalizeMeasureRests, measureRestsAreCanonical, findRestViolations } from './rests'

/**
 * The rest-grouping rules from docs/notation-engraving-spec.md § "Rest Grouping Rules".
 * Rests must REVEAL the beat structure: combine within a beat, never swallow a stronger
 * boundary, dotted values only in compound meter.
 */

const FOUR_FOUR: TimeSig = { beats: 4, beatType: 4 }
const SIX_EIGHT: TimeSig = { beats: 6, beatType: 8 }

let seq = 0
const rest = (duration: NoteEvent['duration'], dots = 0): NoteEvent =>
  ({ id: `r${seq++}`, type: 'rest', duration, dots, voice: 1 })
const note = (duration: NoteEvent['duration'], dots = 0): NoteEvent =>
  ({ id: `n${seq++}`, type: 'note', pitches: [{ id: `p${seq}`, step: 'C', octave: 4, accidental: null }], duration, dots, tied: false, voice: 1 })

// Compact readable shape: 'qr' = quarter rest, 'h.' = dotted half note, etc.
const shape = (evs: NoteEvent[]) =>
  evs.map(e => `${{ whole: 'w', half: 'h', quarter: 'q', eighth: 'e', sixteenth: 's' }[e.duration]}${e.dots ? '.' : ''}${e.type === 'rest' ? 'r' : 'n'}`)

describe('rest grouping — canonical forms (notation spec)', () => {
  const cases: [string, NoteEvent[], TimeSig, string[]][] = [
    // Rule 1 — combine rests within a beat.
    ['two eighth rests on beat 1 → one quarter rest',
      [rest('eighth'), rest('eighth'), note('half'), note('quarter')], FOUR_FOUR, ['qr', 'hn', 'qn']],
    ['a whole beat of sixteenth rests → one quarter rest',
      [rest('sixteenth'), rest('sixteenth'), rest('sixteenth'), rest('sixteenth'), note('half'), note('quarter')], FOUR_FOUR, ['qr', 'hn', 'qn']],

    // Rule 2 — never combine across a stronger boundary. Beats 2+3 straddle the 4/4 midpoint,
    // so they stay two quarter rests; a half rest there would hide the middle of the bar.
    ['beats 2+3 silent → quarter + quarter, NOT a half rest',
      [note('quarter'), rest('quarter'), rest('quarter'), note('quarter')], FOUR_FOUR, ['qn', 'qr', 'qr', 'qn']],

    // Rule 3 — beats 2,3,4 silent: quarter (beat 2) + half (beats 3-4). A dotted half would
    // swallow the bar's midpoint.
    ['beats 2-4 silent → quarter + half, NOT a dotted half rest',
      [note('quarter'), rest('quarter'), rest('quarter'), rest('quarter'), rest('quarter')], FOUR_FOUR, ['qn', 'qr', 'hr']],

    // Beats 1+2 do NOT straddle the midpoint, so they legitimately merge.
    ['beats 1+2 silent → one half rest',
      [rest('quarter'), rest('quarter'), note('half')], FOUR_FOUR, ['hr', 'hn']],

    ['an entire silent bar → a single whole rest',
      [rest('quarter'), rest('quarter'), rest('quarter'), rest('quarter')], FOUR_FOUR, ['wr']],

    // Sixteenth grouping: "1 e" silent, "&" sounding, "a" silent.
    ['1e silent, & note, a silent → eighth rest, note, sixteenth rest',
      [rest('sixteenth'), rest('sixteenth'), note('sixteenth'), rest('sixteenth'), note('half'), note('quarter')],
      FOUR_FOUR, ['er', 'sn', 'sr', 'hn', 'qn']],

    // Compound meter: a whole dotted-quarter beat of silence IS a dotted quarter rest.
    ['6/8 — a full first beat of silence → dotted quarter rest',
      [rest('eighth'), rest('eighth'), rest('eighth'), note('eighth'), note('eighth'), note('eighth')],
      SIX_EIGHT, ['q.r', 'en', 'en', 'en']],

    // ...but a rest may never exceed one compound beat: both beats silent stays two dotted quarters.
    ['6/8 — both beats silent → two dotted quarter rests, not a dotted half',
      [rest('eighth'), rest('eighth'), rest('eighth'), rest('eighth'), rest('eighth'), rest('eighth')],
      SIX_EIGHT, ['q.r', 'q.r']],
  ]

  for (const [name, input, ts, expected] of cases) {
    it(name, () => {
      const out = normalizeMeasureRests(input, ts)
      expect(shape(out)).toEqual(expected)
    })

    it(`${name} — the canonical form is a fixed point`, () => {
      const out = normalizeMeasureRests(input, ts)
      expect(measureRestsAreCanonical(out, ts)).toBe(true)
      // Idempotent: normalizing again changes nothing.
      expect(shape(normalizeMeasureRests(out, ts))).toEqual(shape(out))
    })
  }
})

describe('measureRestsAreCanonical', () => {
  it('rejects a half rest spanning beats 2-3 in 4/4', () => {
    const bad = [note('quarter'), rest('half'), note('quarter')]
    expect(measureRestsAreCanonical(bad, FOUR_FOUR)).toBe(false)
  })

  it('rejects a dotted quarter rest in simple meter', () => {
    const bad = [rest('quarter', 1), rest('eighth'), note('half')]
    expect(measureRestsAreCanonical(bad, FOUR_FOUR)).toBe(false)
  })

  it('rejects unmerged eighth rests inside one beat', () => {
    const bad = [rest('eighth'), rest('eighth'), note('half'), note('quarter')]
    expect(measureRestsAreCanonical(bad, FOUR_FOUR)).toBe(false)
  })

  it('accepts a fully sounding bar (no rests to group)', () => {
    expect(measureRestsAreCanonical([note('half'), note('half')], FOUR_FOUR)).toBe(true)
  })
})

describe('findRestViolations', () => {
  it('reports the offending voice only', () => {
    const v1 = [note('quarter'), rest('half'), note('quarter')].map(e => ({ ...e, voice: 1 as const }))
    const v2 = [note('half'), note('half')].map(e => ({ ...e, voice: 2 as const }))
    expect(findRestViolations([...v1, ...v2], FOUR_FOUR)).toEqual([1])
  })

  it('is empty for a canonical measure', () => {
    const evs = normalizeMeasureRests([note('quarter'), rest('quarter'), rest('quarter'), note('quarter')], FOUR_FOUR)
    expect(findRestViolations(evs, FOUR_FOUR)).toEqual([])
  })

  it('exempts a voice carrying tuplet members (the dyadic grid does not apply there)', () => {
    const a = note('eighth'), b = note('eighth'), c = rest('eighth')
    const tuplets = [{ id: 't1', played: 3, inSpaceOf: 2, memberIds: [a.id, b.id, c.id] }]
    // Would be non-canonical read as straight eighths, but it is a triplet — leave it alone.
    expect(findRestViolations([a, b, c, note('half'), note('quarter')], FOUR_FOUR, tuplets)).toEqual([])
  })
})
