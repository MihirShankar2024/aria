import { describe, it, expect } from 'vitest'
import { Midi } from '@tonejs/midi'
import { scoreToMidi } from './midi'
import { buildSoundingSchedule } from '../playback/schedule'
import { buildExportFixture } from './__fixtures__/score'

/** Export, then re-parse with the same library — the closest thing to "open it in a DAW". */
function roundTrip() {
  return new Midi(scoreToMidi(buildExportFixture()).buffer as ArrayBuffer)
}

describe('MIDI export', () => {
  it('merges a grand staff into one track and keeps other parts separate', () => {
    const midi = roundTrip()
    // 3 parts (trumpet + piano treble + piano bass) but 2 instruments.
    expect(midi.tracks).toHaveLength(2)
    expect(midi.tracks[0].name).toBe('Trumpet in Bb')
    expect(midi.tracks[1].name).toBe('Piano')
  })

  it('assigns General MIDI programs and avoids the percussion channel', () => {
    const midi = roundTrip()
    expect(midi.tracks[0].instrument.number).toBe(56)  // trumpet
    expect(midi.tracks[1].instrument.number).toBe(0)   // acoustic grand piano
    expect(midi.tracks.every(t => t.channel !== 9)).toBe(true)
  })

  it('carries the tempo map, including the change at measure 3', () => {
    const midi = roundTrip()
    expect(midi.header.tempos.map(t => Math.round(t.bpm))).toEqual([120, 60])
    // Measure 3 starts after 8 quarter beats at 120bpm = 4s.
    expect(midi.header.tempos[1].ticks).toBe(midi.header.ppq * 8)
  })

  it('writes the time signature', () => {
    const midi = roundTrip()
    expect(midi.header.timeSignatures[0].timeSignature).toEqual([4, 4])
  })

  it('emits one note per sounding head, at the schedule\'s pitches', () => {
    const score = buildExportFixture()
    const { heads } = buildSoundingSchedule(score)
    const midi = roundTrip()
    const total = midi.tracks.reduce((n, t) => n + t.notes.length, 0)
    expect(total).toBe(heads.length)
    // Same pitch multiset as the schedule — no transposition applied on the way out.
    const exported = midi.tracks.flatMap(t => t.notes.map(n => n.midi)).sort((a, b) => a - b)
    expect(exported).toEqual(heads.map(h => h.midi).sort((a, b) => a - b))
  })

  it('merges the tie across the barline into one sustained note', () => {
    const midi = roundTrip()
    const trumpet = midi.tracks[0]
    // F4 = 65. The m1 quarter is tied to the m2 quarter, so it must appear ONCE at 2 beats long,
    // not twice at 1 beat. At 120bpm a quarter is 0.5s.
    const f4 = trumpet.notes.filter(n => n.midi === 65)
    expect(f4).toHaveLength(1)
    expect(f4[0].duration).toBeCloseTo(1.0, 2)
  })

  it('places the triplet inside a single beat', () => {
    const midi = roundTrip()
    const trumpet = midi.tracks[0]
    // The eighth triplet is D4/E4/F4-ish at beats 2-3 of bar 1; each lasts a third of a beat.
    const d4 = trumpet.notes.find(n => n.midi === 62)
    expect(d4).toBeDefined()
    expect(d4!.duration).toBeCloseTo(0.5 / 3, 3)
  })

  it('produces a parseable type-1 file with a non-trivial length', () => {
    const bytes = scoreToMidi(buildExportFixture())
    expect(bytes.length).toBeGreaterThan(100)
    // "MThd" header chunk.
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x4d, 0x54, 0x68, 0x64])
  })
})

/**
 * Structural validation done WITHOUT @tonejs/midi.
 *
 * Every other test in this file re-parses with the same library that wrote the file, so a bug in
 * that library — or in how we hand the bytes to the download path — would round-trip cleanly and
 * still produce a file no other player accepts. This walks the raw chunks instead.
 */
function parseChunks(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const magic = String.fromCharCode(...bytes.slice(0, 4))
  const headerLength = view.getUint32(4)
  const format = view.getUint16(8)
  const trackCount = view.getUint16(10)
  const division = view.getUint16(12)

  const tracks: { id: string; declared: number; available: number; endsWithEot: boolean }[] = []
  let pos = 8 + headerLength
  while (pos + 8 <= bytes.length) {
    const id = String.fromCharCode(...bytes.slice(pos, pos + 4))
    const declared = view.getUint32(pos + 4)
    const body = bytes.slice(pos + 8, pos + 8 + declared)
    tracks.push({
      id,
      declared,
      available: body.length,
      // FF 2F 00 — End of Track. Players reject a track without it.
      endsWithEot: body.length >= 3 && body[body.length - 3] === 0xff
        && body[body.length - 2] === 0x2f && body[body.length - 1] === 0x00,
    })
    pos += 8 + declared
  }
  return { magic, headerLength, format, trackCount, division, tracks, trailing: bytes.length - pos }
}

describe('MIDI export — raw file structure', () => {
  it('is a well-formed Standard MIDI File', () => {
    const smf = parseChunks(scoreToMidi(buildExportFixture()))
    expect(smf.magic).toBe('MThd')
    expect(smf.headerLength).toBe(6)
    expect(smf.format).toBe(1)
    expect(smf.division).toBeGreaterThan(0)
    // The header's track count must match the chunks actually present, with nothing left over.
    expect(smf.tracks).toHaveLength(smf.trackCount)
    expect(smf.trailing).toBe(0)
  })

  it('gives every track an accurate length and an End of Track event', () => {
    const smf = parseChunks(scoreToMidi(buildExportFixture()))
    expect(smf.tracks.length).toBeGreaterThan(0)
    for (const track of smf.tracks) {
      expect(track.id).toBe('MTrk')
      // A declared length longer than the bytes present is the classic truncated-file bug.
      expect(track.available).toBe(track.declared)
      expect(track.endsWithEot).toBe(true)
    }
  })

  it('stays well-formed for an empty score', () => {
    const empty = buildExportFixture()
    empty.parts = []
    const smf = parseChunks(scoreToMidi(empty))
    expect(smf.magic).toBe('MThd')
    expect(smf.trailing).toBe(0)
    expect(smf.tracks).toHaveLength(smf.trackCount)
  })
})
