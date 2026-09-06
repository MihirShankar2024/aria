/**
 * Standard MIDI File (type 1) export.
 *
 * This is a thin adapter over `buildSoundingSchedule` — the same pure-data schedule that drives
 * playback and the AI's analysis tools — so exported MIDI sounds exactly like the Play button.
 * Nothing here re-derives pitch or timing.
 *
 * Pitch is CONCERT pitch, which is what MIDI wants: the model already stores concert pitch, and a
 * Bb trumpet's written transposition is a notation concern, not a sounding one.
 */
import { Midi } from '@tonejs/midi'
import type { Score } from '../../types/score'
import { buildSoundingSchedule } from '../playback/schedule'
import { effectiveTimeSigAt, measureCapacity } from '../beats'
import { INSTRUMENT_DB } from '../instruments'
import { instrumentGroups } from './partGroups'

export const MIDI_MIME = 'audio/midi'
export const MIDI_EXT = 'mid'

/** @tonejs/midi's Header exposes `ppq` read-only, so we read its value rather than setting one. */
const PPQ = new Midi().header.ppq

/** MIDI reserves channel 9 for percussion; pitched tracks skip it. */
function channelFor(trackIndex: number): number {
  const ch = trackIndex % 15
  return ch >= 9 ? ch + 1 : ch
}

/**
 * Tick offset of the start of each measure, indexed by measure number - 1, plus one trailing entry
 * for the end of the last bar. Measure lengths vary with mid-score time-signature changes, so this
 * is a running sum of each bar's capacity rather than a multiplication.
 */
function measureStartTicks(score: Score): number[] {
  const reference = score.parts[0]
  const count = Math.max(0, ...score.parts.map(p => p.measures.length))
  const starts: number[] = []
  let ticks = 0
  for (let i = 0; i < count; i++) {
    starts.push(ticks)
    const timeSig = reference
      ? effectiveTimeSigAt(reference.measures, i, score.globalTimeSig)
      : score.globalTimeSig
    ticks += measureCapacity(timeSig) * PPQ   // capacity is in quarter-note beats
  }
  starts.push(ticks)
  return starts
}

export function scoreToMidi(score: Score): Uint8Array {
  const midi = new Midi()
  midi.header.name = score.title

  // The tempo and time-signature maps must be in place BEFORE any note is added: `addNote` takes
  // seconds and converts to ticks through this map.
  const starts = measureStartTicks(score)
  const tempos = [{ ticks: 0, bpm: score.tempo }]
  for (const change of score.tempoChanges) {
    const ticks = starts[change.measureNumber - 1]
    if (ticks === undefined) continue
    if (ticks === 0) tempos[0].bpm = change.tempo
    else tempos.push({ ticks, bpm: change.tempo })
  }
  midi.header.tempos = tempos

  const reference = score.parts[0]
  const timeSignatures = [{ ticks: 0, timeSignature: [score.globalTimeSig.beats, score.globalTimeSig.beatType] }]
  if (reference) {
    reference.measures.forEach((measure, i) => {
      if (!measure.timeSig || i === 0) return
      timeSignatures.push({ ticks: starts[i], timeSignature: [measure.timeSig.beats, measure.timeSig.beatType] })
    })
  }
  midi.header.timeSignatures = timeSignatures
  midi.header.update()

  const { heads } = buildSoundingSchedule(score)
  const byPart = new Map<string, typeof heads>()
  for (const head of heads) {
    const list = byPart.get(head.partId)
    if (list) list.push(head)
    else byPart.set(head.partId, [head])
  }

  instrumentGroups(score).forEach((group, i) => {
    const track = midi.addTrack()
    const lead = group[0]
    track.name = group.length > 1 ? INSTRUMENT_DB[lead.instrument]?.displayName ?? lead.name : lead.name
    track.channel = channelFor(i)
    track.instrument.number = INSTRUMENT_DB[lead.instrument]?.midiProgram ?? 0
    for (const part of group) {
      for (const head of byPart.get(part.id) ?? []) {
        track.addNote({
          midi: head.midi,
          time: head.startSec,
          duration: head.durSec,
          // `dynamic` is the 0-1 velocity baseline the playback engine uses for this measure.
          velocity: Math.max(0, Math.min(1, head.dynamic)),
        })
      }
    }
  })

  return midi.toArray()
}
