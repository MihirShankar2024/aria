import type { PitchEvent } from '../../types/audio'

/** A detected note after cleanup: one pitch, seconds, monophonic (no overlaps). */
export interface CleanNote {
  startSec: number
  endSec: number
  midi: number
  confidence: number      // 0–1 (detector amplitude)
  slurredIn?: boolean     // see PitchEvent.slurredIn
  reattack?: boolean      // see PitchEvent.reattack — kept so a re-attack cannot extend a legato group
}

export interface CleanOptions {
  tempo: number                    // bpm (quarter), for the minimum-length rule
  minAmplitude?: number            // default 0.25
}

const MERGE_GAP_SAME = 0.03     // s — a same-pitch split this short is a detector artefact…
                                //     …unless the detector flagged a re-attack there
const BLIP_JOIN_GAP = 0.06      // s — a dropped blip this close extends its predecessor
const OCTAVE_BLIP_MAX = 0.15    // s — only a note this short can be an octave error

/**
 * Turn detector output into a clean monophonic line. The detector (contour.ts) has already
 * decided pitches — tuning, vibrato and scoops are handled there — so `midiNote` is taken as is.
 * Deterministic, order of passes matters:
 *  1. drop quiet detections
 *  2. force monophony (trim overlaps)
 *  3. drop notes shorter than half a sixteenth (a contiguous predecessor absorbs the time)
 *  4. merge same-pitch micro-gaps that weren't re-attacked
 *  5. fix octave BLIPS (short, isolated)
 */
export function cleanNotes(events: PitchEvent[], opts: CleanOptions): CleanNote[] {
  const minAmp = opts.minAmplitude ?? 0.25
  let notes = events
    .filter(e => e.amplitude >= minAmp && e.endTime > e.startTime)
    .map(e => ({ startSec: e.startTime, endSec: e.endTime, midi: e.midiNote, confidence: e.amplitude, reattack: !!e.reattack, slurredIn: !!e.slurredIn }))
    .sort((a, b) => a.startSec - b.startSec)

  // 2. monophony. Two detections that mostly coincide are one sung note plus a harmonic/ghost:
  //    keep the louder. A later attack that only overlaps the tail simply cuts the earlier off.
  const mono: typeof notes = []
  for (const n of notes) {
    const prev = mono.at(-1)
    if (prev && prev.endSec > n.startSec) {
      const overlap = Math.min(prev.endSec, n.endSec) - n.startSec
      const shorter = Math.min(prev.endSec - prev.startSec, n.endSec - n.startSec)
      if (overlap > 0.5 * shorter) {
        if (n.confidence > prev.confidence) mono[mono.length - 1] = n
        continue
      }
      prev.endSec = n.startSec
    }
    mono.push(n)
  }
  notes = mono.filter(n => n.endSec - n.startSec > 0.005)

  // 3. minimum length: half a sixteenth at the tempo
  const minLen = 60 / opts.tempo / 8
  const long: typeof notes = []
  for (const n of notes) {
    if (n.endSec - n.startSec >= minLen) { long.push({ ...n }); continue }
    const prev = long.at(-1)
    if (prev && n.startSec - prev.endSec < BLIP_JOIN_GAP) prev.endSec = n.endSec
  }

  // 4. same-pitch fragments. A note the detector flagged as RE-ATTACKED is a repeated note,
  //    however small the gap.
  const merged: typeof notes = []
  for (const n of long) {
    const prev = merged.at(-1)
    if (prev && n.midi === prev.midi && n.startSec - prev.endSec < MERGE_GAP_SAME && !n.reattack) {
      prev.endSec = n.endSec
      prev.confidence = Math.max(prev.confidence, n.confidence)
      continue
    }
    merged.push(n)
  }

  // 5. octave errors: a SHORT isolated note ~an octave from BOTH neighbours, which agree with each
  //    other. Long notes are left alone — a melody may genuinely leap an octave and back (69-57-69).
  for (let i = 1; i + 1 < merged.length; i++) {
    const a = merged[i - 1].midi, b = merged[i].midi, c = merged[i + 1].midi
    const len = merged[i].endSec - merged[i].startSec
    if (len < OCTAVE_BLIP_MAX && Math.abs(a - c) <= 5 && Math.abs(b - a) >= 11 && Math.abs(b - c) >= 11) {
      merged[i].midi += b > a ? -12 : 12
    }
  }

  return merged.map(n => ({
    startSec: n.startSec, endSec: n.endSec, midi: n.midi, confidence: n.confidence,
    ...(n.slurredIn ? { slurredIn: true } : {}),
    ...(n.reattack ? { reattack: true } : {}),
  }))
}
