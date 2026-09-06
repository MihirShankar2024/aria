/**
 * A deliberately awkward score, shared by the export test suites.
 *
 * It exercises every feature that has historically broken a round-trip: a triplet, two voices in one
 * bar, a chord, a tie ACROSS a barline, a slur (same storage as a tie, distinguished only by pitch),
 * a double-dotted note, a dynamic and a hairpin, a mid-score key change, a tempo change, a grand
 * staff (two linked parts, one instrument), and a transposing instrument.
 *
 * Ids are fixed strings rather than uuids so failures point at a nameable note.
 */
import type { Score, Part, Note, Rest, Pitch, NoteEvent } from '../../../types/score'

const p = (step: Pitch['step'], octave: number, id: string, accidental: Pitch['accidental'] = null): Pitch =>
  ({ id, step, octave, accidental })

const note = (
  id: string,
  duration: Note['duration'],
  pitches: Pitch[],
  extra: Partial<Note> = {},
): Note => ({ id, type: 'note', pitches, duration, dots: 0, tied: false, voice: 1, ...extra })

const rest = (id: string, duration: Rest['duration'], extra: Partial<Rest> = {}): Rest =>
  ({ id, type: 'rest', duration, dots: 0, voice: 1, ...extra })

/** A part of `count` bars, every bar one whole note at `step`/`octave`. Used for the piano staves. */
function wholeNotePart(
  id: string, name: string, instrument: string, clef: Part['clef'],
  step: Pitch['step'], octave: number, count: number,
): Part {
  return {
    id, name, instrument, clef,
    measures: Array.from({ length: count }, (_, i) => ({
      id: `${id}-m${i + 1}`,
      number: i + 1,
      notes: [note(`${id}-n${i + 1}`, 'whole', [p(step, octave, `${id}-p${i + 1}`)])] as NoteEvent[],
      ...(i === 2 ? { keySig: { fifths: 2, mode: 'major' as const } } : {}),
    })),
  }
}

export function buildExportFixture(): Score {
  const trumpet: Part = {
    id: 'tpt',
    name: 'Trumpet in Bb',
    instrument: 'trumpet_bb',
    clef: 'treble',
    measures: [
      {
        id: 'tpt-m1',
        number: 1,
        // 4/4 = 4 quarter beats: 1 (quarter) + 1 (chord) + 1 (eighth triplet) + 1 (tied quarter).
        notes: [
          note('n1', 'quarter', [p('C', 4, 'n1-c')], { articulations: [{ type: 'staccato' }] }),
          note('n2', 'quarter', [p('C', 4, 'n2-c'), p('E', 4, 'n2-e'), p('G', 4, 'n2-g')]),
          note('n3', 'eighth', [p('D', 4, 'n3-d')]),
          note('n4', 'eighth', [p('E', 4, 'n4-e')]),
          // B3, deliberately NOT F4: the tied note below is F4, and the export tests identify
          // notes by pitch, so every pitch in this bar has to be distinguishable.
          note('n5', 'eighth', [p('B', 3, 'n5-b')]),
          note('n6', 'quarter', [p('F', 4, 'n6-f')], { tied: true }),
          // Voice 2 shares the bar — this is what forces a <backup> in MusicXML.
          note('v2a', 'whole', [p('G', 3, 'v2a-g')], { voice: 2 }),
        ],
        tuplets: [{ id: 't1', played: 3, inSpaceOf: 2, memberIds: ['n3', 'n4', 'n5'] }],
      },
      {
        id: 'tpt-m2',
        number: 2,
        // 1 + 1.5 + 0.5 + 1 = 4.
        notes: [
          note('n7', 'quarter', [p('F', 4, 'n7-f')]),
          note('n8', 'quarter', [p('G', 4, 'n8-g')], { dots: 1 }),
          note('n9', 'eighth', [p('A', 4, 'n9-a')]),
          note('n10', 'quarter', [p('B', 4, 'n10-b')]),
        ],
      },
      {
        id: 'tpt-m3',
        number: 3,
        // Double-dotted half (3.5) + eighth (0.5) = 4.
        notes: [
          note('n11', 'half', [p('C', 5, 'n11-c')], { dots: 2 }),
          note('n12', 'eighth', [p('D', 5, 'n12-d')], { articulations: [{ type: 'accent' }, { type: 'fermata' }] }),
        ],
        keySig: { fifths: 2, mode: 'major' },
      },
      { id: 'tpt-m4', number: 4, notes: [rest('n13', 'whole')] },
    ],
    ties: [
      // A true TIE: same pitch (F4) across the m1/m2 barline.
      { id: 'tie1', from: { note: 'n6', pitch: 'n6-f' }, to: { note: 'n7', pitch: 'n7-f' } },
      // A SLUR: different pitches (G4 → B4). Same storage; the engine tells them apart by pitch.
      { id: 'slur1', from: { note: 'n8', pitch: 'n8-g' }, to: { note: 'n10', pitch: 'n10-b' } },
    ],
    annotations: [
      { id: 'a1', kind: 'glyph', glyph: '', symbolId: 'dyn.f', anchor: { measureId: 'tpt-m1', dx: 10, dy: -30 } },
      { id: 'a2', kind: 'line', lineType: 'cresc', anchor: { measureId: 'tpt-m2', dx: 5, dy: 60 }, endDX: 120, endDY: 60 },
    ],
  }

  const trebleStaff = wholeNotePart('pno', 'Piano', 'piano', 'treble', 'C', 5, 4)
  const bassStaff = wholeNotePart('pnob', 'Piano (bass)', 'piano_bass', 'bass', 'C', 3, 4)
  trebleStaff.grandStaffPartnerId = bassStaff.id
  bassStaff.grandStaffPartnerId = trebleStaff.id

  return {
    id: 'fixture',
    title: 'Fixture & "Test" Piece',   // deliberately contains XML-hostile characters
    tempo: 120,
    globalTimeSig: { beats: 4, beatType: 4 },
    globalKeySig: { fifths: 0, mode: 'major' },
    parts: [trumpet, trebleStaff, bassStaff],
    tempoChanges: [{ measureNumber: 3, tempo: 60 }],
  }
}
