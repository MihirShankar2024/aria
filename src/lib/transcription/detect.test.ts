import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'fflate'
import { decodeFixture } from './__fixtures__/fixture'
import { decodeMonophonic, voiceLevelDb } from './contour'
import { transcribe } from './pipeline'
import { toUnits } from './notate'
import { detectWithSource } from './detect'
import { TAKES, synth } from '../../../scripts/transcription-eval/takes'

// Real Basic Pitch posteriors of synthetic sung takes (scripts/transcription-eval), decoded and
// transcribed end to end: pitch sequence and rhythm must come out exactly as sung.
const load = (name: string) => decodeFixture(gunzipSync(readFileSync(new URL(`./__fixtures__/${name}.post.gz`, import.meta.url))))

function run(name: string) {
  const f = load(name)
  const events = decodeMonophonic(f)
  const t = transcribe(events, f.beatZeroSec, { tempo: f.take.bpm, timeSig: { beats: 4, beatType: 4 }, keySig: { fifths: 0, mode: 'major' }, grid: 1 })
  const onsets: number[] = []
  f.take.notes.reduce((p, n) => { onsets.push(p); return p + n.units }, 0)
  return {
    gotMidi: t.events.map(e => e.pitches[0].midi),
    wantMidi: f.take.notes.map(n => n.midi),
    gotOnsets: t.events.map(e => toUnits(e.onset) - toUnits(t.events[0].onset)),
    wantOnsets: onsets,
  }
}

describe('monophonic decode on real model output', () => {
  it.each([
    ['vib70', 'wide ±70¢ vibrato does not split notes into neighbours'],
    ['drift0to-80_vib30', 'a singer drifting 80¢ flat stays in key'],
    ['scoop200_vib50', 'scoops from 2 semitones below are part of their note'],
    ['legato_glide_vib40', 'legato glides; repeated notes re-articulated with only a level dip'],
    ['sharp55_vib30', 'a singer uniformly 55¢ sharp is read in the key, not a semitone up'],
    ['tremolo12_vib60', '12 dB loudness swells with the vibrato do not chop held notes'],
    ['attack_flat100_100ms', 'a start a semitone flat for 100 ms, then corrected, is one note'],
    ['attack_overshoot80', 'overshooting a leap by 80¢, then settling, is one note'],
    ['wobble60_halves', 'slow ±60¢ wander on half notes does not flicker between neighbours'],
    ['breathy_mid_110ms', 'a 110 ms breathy moment mid-note (pitch lost, loudness kept) is one note'],
    ['snr14_attack_overshoot80', 'room noise 14 dB under the voice: "la-la" repeats still split'],
    ['guard_neighbor16ths', 'real semitone-neighbour 16ths survive all of the above'],
  ])('%s: %s', name => {
    const r = run(name)
    expect(r.gotMidi).toEqual(r.wantMidi)
    expect(r.gotOnsets).toEqual(r.wantOnsets)
  })
})

// The full path the app runs: the same posteriors plus the take's audio (re-synthesised; the
// fixtures came from this exact audio), so the articulation cues, boundary model and source guess
// are exercised too.
describe('detectWithSource on real model output + audio', () => {
  it.each([
    'vib70', 'legato_glide_vib40', 'tremolo12_vib60', 'attack_overshoot80', 'wobble60_halves',
    'breathy_mid_110ms', 'snr14_attack_overshoot80', 'guard_neighbor16ths', 'scoop200_vib50',
  ])('%s', name => {
    const f = load(name)
    const take = TAKES.find(t => t.name === name)!
    const d = detectWithSource(f, synth(take).pcm)
    expect(d.source).toBe('voice')
    const t = transcribe(d.events, f.beatZeroSec, { tempo: f.take.bpm, timeSig: { beats: 4, beatType: 4 }, keySig: { fifths: 0, mode: 'major' }, grid: 1 })
    const onsets: number[] = []
    f.take.notes.reduce((p, n) => { onsets.push(p); return p + n.units }, 0)
    expect(t.events.map(e => e.pitches[0].midi)).toEqual(f.take.notes.map(n => n.midi))
    expect(t.events.map(e => toUnits(e.onset) - toUnits(t.events[0].onset))).toEqual(onsets)
  })
})

describe('voiceLevelDb', () => {
  // a note at 0 dB with a 12 dB "la" trough, over 1 s of silence
  const take = (gainDb: number, noiseDb: number) => {
    const power = [...Array(40).fill(-Infinity), ...Array(30).fill(0), -12, ...Array(30).fill(0)]
    return power.map(db => 10 * Math.log10(10 ** ((db + gainDb) / 10) + 10 ** (noiseDb / 10)))
  }
  const trough = (e: ArrayLike<number>) => e[50] - e[70]

  it('reads the same dip whatever the input gain or room noise', () => {
    const clean = trough(voiceLevelDb(take(0, -60)))
    expect(clean).toBeCloseTo(12, 1)
    expect(trough(voiceLevelDb(take(-30, -90)))).toBeCloseTo(clean, 1)
    expect(trough(take(0, -14))).toBeLessThan(10.5)         // noise fills the raw dip in…
    expect(trough(voiceLevelDb(take(0, -14)))).toBeCloseTo(clean, 1)   // …the voice level doesn't
  })

  it('leaves a take with no silence nearly untouched', () => {
    const e = [...Array(60).fill(0), ...Array(40).fill(-6)]
    const v = voiceLevelDb(e)
    expect(v[0] - v[99]).toBeGreaterThan(5.5)
    expect(v[0] - v[99]).toBeLessThan(7.5)
  })
})
