// @vitest-environment jsdom
// The assertions below inspect the emitted XML through a real DOM, the way a reader such as
// MuseScore would. Only this suite needs a DOM; the rest of the test run stays on node.
import { describe, it, expect, beforeAll } from 'vitest'
import { scoreToMusicXML } from './serializer'
import { buildExportFixture } from '../export/__fixtures__/score'
import type { Score } from '../../types/score'

/**
 * These tests parse the emitted XML and assert on its STRUCTURE. They never string-match the
 * output — the acceptance criterion is what a reader (MuseScore) sees, not our formatting.
 */

let doc: Document
let xml: string

function parse(source: string): Document {
  const parsed = new DOMParser().parseFromString(source, 'application/xml')
  const error = parsed.querySelector('parsererror')
  if (error) throw new Error(`XML did not parse: ${error.textContent}`)
  return parsed
}

/** All <note> elements of a part, in document order. */
const notesOf = (partId: string) =>
  Array.from(doc.querySelectorAll(`part[id="${partId}"] note`))

/** The <note> whose written pitch is step+octave (first match). */
function noteWith(partId: string, step: string, octave: number): Element | undefined {
  return notesOf(partId).find(n =>
    n.querySelector('pitch > step')?.textContent === step
    && n.querySelector('pitch > octave')?.textContent === String(octave))
}

beforeAll(() => {
  xml = scoreToMusicXML(buildExportFixture())
  doc = parse(xml)
})

describe('MusicXML export — document shape', () => {
  it('is well-formed partwise MusicXML 3.1', () => {
    expect(doc.documentElement.tagName).toBe('score-partwise')
    expect(doc.documentElement.getAttribute('version')).toBe('3.1')
  })

  it('escapes XML-hostile characters in the title', () => {
    expect(doc.querySelector('work-title')?.textContent).toBe('Fixture & "Test" Piece')
    expect(xml).toContain('&amp;')
    expect(xml).not.toContain('& "')
  })

  it('lists one score-part per instrument, merging the grand staff', () => {
    const parts = Array.from(doc.querySelectorAll('part-list > score-part'))
    expect(parts).toHaveLength(2)
    expect(parts.map(p => p.querySelector('part-name')?.textContent)).toEqual(['Trumpet in Bb', 'Piano'])
    // Every <part> must have a matching <score-part>, or the file is invalid.
    const declared = parts.map(p => p.getAttribute('id')).sort()
    const bodies = Array.from(doc.querySelectorAll('score-partwise > part')).map(p => p.getAttribute('id')).sort()
    expect(bodies).toEqual(declared)
  })

  it('gives each part a 1-based General MIDI program', () => {
    const programs = Array.from(doc.querySelectorAll('midi-program')).map(e => e.textContent)
    expect(programs).toEqual(['57', '1'])   // trumpet 56+1, piano 0+1
  })
})

describe('MusicXML export — attributes', () => {
  it('emits a clef for every part', () => {
    const trumpetClef = doc.querySelector('part[id="tpt"] clef')
    expect(trumpetClef?.querySelector('sign')?.textContent).toBe('G')
    expect(trumpetClef?.querySelector('line')?.textContent).toBe('2')
  })

  it('declares two staves and two clefs for the grand staff', () => {
    const piano = doc.querySelector('part[id="pno"]')!
    expect(piano.querySelector('staves')?.textContent).toBe('2')
    const clefs = Array.from(piano.querySelectorAll('clef'))
    expect(clefs).toHaveLength(2)
    expect(clefs.map(c => c.querySelector('sign')?.textContent)).toEqual(['G', 'F'])
    expect(clefs.map(c => c.getAttribute('number'))).toEqual(['1', '2'])
  })

  it('emits <transpose> for the Bb trumpet and none for the piano', () => {
    const transpose = doc.querySelector('part[id="tpt"] transpose')
    expect(transpose?.querySelector('chromatic')?.textContent).toBe('-2')
    expect(transpose?.querySelector('diatonic')?.textContent).toBe('-1')
    expect(doc.querySelector('part[id="pno"] transpose')).toBeNull()
  })

  it('writes the key signature transposed for the trumpet', () => {
    // Concert C major (0 fifths) is written D major (2 sharps) for a Bb instrument.
    const firstKey = doc.querySelector('part[id="tpt"] measure[number="1"] key > fifths')
    expect(firstKey?.textContent).toBe('2')
    // The piano keeps concert C.
    expect(doc.querySelector('part[id="pno"] measure[number="1"] key > fifths')?.textContent).toBe('0')
  })

  it('writes the mid-score key change at measure 3, also transposed', () => {
    const m3 = doc.querySelector('part[id="tpt"] measure[number="3"] key > fifths')
    expect(m3?.textContent).toBe('4')   // concert D (2 sharps) written as E (4 sharps)
    // Measures that do not change key must not restate one.
    expect(doc.querySelector('part[id="tpt"] measure[number="2"] key')).toBeNull()
  })

  it('states divisions once, in the first measure', () => {
    const divisions = doc.querySelectorAll('part[id="tpt"] divisions')
    expect(divisions).toHaveLength(1)
    // The eighth-note triplet needs thirds of a beat, so divisions must be a multiple of 3.
    expect(Number(divisions[0].textContent) % 3).toBe(0)
  })
})

describe('MusicXML export — notes', () => {
  it('transposes written pitch for the trumpet', () => {
    // Concert C4 (n1) is written D4 for a Bb trumpet.
    expect(noteWith('tpt', 'D', 4)).toBeDefined()
    // The piano is not transposed.
    expect(noteWith('pno', 'C', 5)).toBeDefined()
  })

  it('writes a chord as <chord/> on the follow-on noteheads', () => {
    const chordNotes = notesOf('tpt').filter(n => n.querySelector('chord'))
    // The 3-note chord contributes exactly two <chord/> heads.
    expect(chordNotes).toHaveLength(2)
  })

  it('emits both <tie> and <tied> for a real tie, on start and stop', () => {
    const part = doc.querySelector('part[id="tpt"]')!
    expect(part.querySelectorAll('tie[type="start"]')).toHaveLength(1)
    expect(part.querySelectorAll('tie[type="stop"]')).toHaveLength(1)
    expect(part.querySelectorAll('tied[type="start"]')).toHaveLength(1)
    expect(part.querySelectorAll('tied[type="stop"]')).toHaveLength(1)
  })

  it('emits a numbered <slur>, not a tie, for a span between different pitches', () => {
    const part = doc.querySelector('part[id="tpt"]')!
    const start = part.querySelector('slur[type="start"]')
    const stop = part.querySelector('slur[type="stop"]')
    expect(start).not.toBeNull()
    expect(stop).not.toBeNull()
    expect(start!.getAttribute('number')).toBe(stop!.getAttribute('number'))
  })

  it('writes tuplet time-modification and brackets', () => {
    const part = doc.querySelector('part[id="tpt"]')!
    const mods = Array.from(part.querySelectorAll('time-modification'))
    expect(mods).toHaveLength(3)
    expect(mods[0].querySelector('actual-notes')?.textContent).toBe('3')
    expect(mods[0].querySelector('normal-notes')?.textContent).toBe('2')
    expect(part.querySelectorAll('tuplet[type="start"]')).toHaveLength(1)
    expect(part.querySelectorAll('tuplet[type="stop"]')).toHaveLength(1)
  })

  it('repeats <dot/> for a double-dotted note', () => {
    const doubleDotted = notesOf('tpt').find(n => n.querySelectorAll('dot').length === 2)
    expect(doubleDotted).toBeDefined()
    expect(doubleDotted!.querySelector('type')?.textContent).toBe('half')
  })

  it('backs the cursor up between concurrent voices', () => {
    const m1 = doc.querySelector('part[id="tpt"] measure[number="1"]')!
    expect(m1.querySelectorAll('backup')).toHaveLength(1)
    const voices = new Set(Array.from(m1.querySelectorAll('note > voice')).map(v => v.textContent))
    expect(voices).toEqual(new Set(['1', '2']))
  })

  it('offsets voice numbers per staff and tags each note with its staff', () => {
    const m1 = doc.querySelector('part[id="pno"] measure[number="1"]')!
    const staves = Array.from(m1.querySelectorAll('note > staff')).map(s => s.textContent)
    expect(staves).toEqual(['1', '2'])
    const voices = Array.from(m1.querySelectorAll('note > voice')).map(v => v.textContent)
    expect(voices).toEqual(['1', '5'])   // staff 2 voices start at 5
  })

  it('keeps DTD child order within a note', () => {
    const note = notesOf('tpt')[0]
    const order = Array.from(note.children).map(c => c.tagName)
    const expected = ['chord', 'pitch', 'rest', 'duration', 'tie', 'voice', 'type', 'dot',
      'accidental', 'time-modification', 'staff', 'notations']
    const rank = (t: string) => expected.indexOf(t)
    expect(order.every(t => rank(t) >= 0)).toBe(true)
    const ranks = order.map(rank)
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks)
  })

  it('writes a rest as <rest/> with no pitch', () => {
    const rest = notesOf('tpt').find(n => n.querySelector('rest'))
    expect(rest).toBeDefined()
    expect(rest!.querySelector('pitch')).toBeNull()
  })
})

describe('MusicXML export — expression', () => {
  it('writes a dynamic as a <direction>', () => {
    const dynamics = doc.querySelector('part[id="tpt"] direction dynamics')
    expect(dynamics).not.toBeNull()
    expect(dynamics!.firstElementChild?.tagName).toBe('f')
  })

  it('opens and closes a hairpin', () => {
    const m2 = doc.querySelector('part[id="tpt"] measure[number="2"]')!
    const wedges = Array.from(m2.querySelectorAll('wedge')).map(w => w.getAttribute('type'))
    expect(wedges).toEqual(['crescendo', 'stop'])
  })

  it('writes articulations and a fermata', () => {
    const part = doc.querySelector('part[id="tpt"]')!
    expect(part.querySelector('articulations > staccato')).not.toBeNull()
    expect(part.querySelector('articulations > accent')).not.toBeNull()
    expect(part.querySelector('notations > fermata')).not.toBeNull()
  })

  it('writes the initial tempo and the change at measure 3', () => {
    const part = doc.querySelector('part[id="tpt"]')!
    const sounds = Array.from(part.querySelectorAll('sound[tempo]')).map(s => s.getAttribute('tempo'))
    expect(sounds).toEqual(['120', '60'])
    const m3 = part.querySelector('measure[number="3"] metronome > per-minute')
    expect(m3?.textContent).toBe('60')
  })
})

describe('MusicXML export — edge cases', () => {
  it('handles an empty score without crashing', () => {
    const empty: Score = {
      id: 'e', title: 'Empty', tempo: 100,
      globalTimeSig: { beats: 4, beatType: 4 },
      globalKeySig: { fifths: 0, mode: 'major' },
      parts: [], tempoChanges: [],
    }
    const parsed = parse(scoreToMusicXML(empty))
    expect(parsed.querySelectorAll('part')).toHaveLength(0)
  })
})

describe('MusicXML export — overlapping slurs', () => {
  it('gives concurrent slurs distinct numbers so a reader can pair them', () => {
    const score = buildExportFixture()
    const trumpet = score.parts[0]
    // Two slurs that overlap in time: n1→n5 spans the bar, n2→n3 sits inside it.
    trumpet.ties = [
      { id: 's1', from: { note: 'n1', pitch: 'n1-c' }, to: { note: 'n5', pitch: 'n5-b' } },
      { id: 's2', from: { note: 'n2', pitch: 'n2-e' }, to: { note: 'n3', pitch: 'n3-d' } },
    ]
    const part = parse(scoreToMusicXML(score)).querySelector('part[id="tpt"]')!
    const starts = Array.from(part.querySelectorAll('slur[type="start"]'))
      .map(s => s.getAttribute('number'))
    expect(new Set(starts).size).toBe(2)
    // Each number must open and close exactly once.
    for (const number of starts) {
      expect(part.querySelectorAll(`slur[type="start"][number="${number}"]`)).toHaveLength(1)
      expect(part.querySelectorAll(`slur[type="stop"][number="${number}"]`)).toHaveLength(1)
    }
  })

  it('reuses a number once the earlier slur has closed', () => {
    const score = buildExportFixture()
    score.parts[0].ties = [
      // Endpoints must differ in pitch, or the span is a TIE rather than a slur.
      { id: 's1', from: { note: 'n1', pitch: 'n1-c' }, to: { note: 'n2', pitch: 'n2-e' } },
      { id: 's2', from: { note: 'n3', pitch: 'n3-d' }, to: { note: 'n5', pitch: 'n5-b' } },
    ]
    const part = parse(scoreToMusicXML(score)).querySelector('part[id="tpt"]')!
    const starts = Array.from(part.querySelectorAll('slur[type="start"]'))
      .map(s => s.getAttribute('number'))
    expect(starts).toEqual(['1', '1'])
  })
})
