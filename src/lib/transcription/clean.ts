import type { PitchEvent } from '../../types/audio'

/** A detected note after cleanup: one pitch, seconds, monophonic (no overlaps). */
export interface CleanNote {
  startSec: number
  endSec: number
  midi: number
  confidence: number      // 0–1 (detector amplitude)
}

export interface CleanOptions {
  tempo: number                    // bpm (quarter), for the minimum-length rule
  minAmplitude?: number            // default 0.25
}

const MERGE_GAP_SAME = 0.03     // s — a same-pitch split this short is a detector artefact…
                                //     …unless the detector flagged a re-attack there
const MERGE_GAP_WOBBLE = 0.06   // s — a ±1 semitone fragment this close is vibrato / a scoop
const WOBBLE_MAX_LEN = 0.12     // s — …if the fragment itself is this short
const TUNING_WINDOW = 4         // s — the singer's tuning reference is local: ± this around a note
const OCTAVE_BLIP_MAX = 0.15    // s — only a note this short can be an octave error

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/**
 * The tuning offset (cents) to remove from each event: the median `cents` of the events within
 * ±TUNING_WINDOW s of it. Local rather than global so a singer who drifts flat over a long take is
 * judged against where they are NOW (a global median mis-rounded notes at the far end of a −80¢
 * drift). Falls back to the global median when the window holds < 3 measured notes, and to 0 when
 * the whole take does.
 */
export function tuningOffsets(events: PitchEvent[]): number[] {
  const measured = events.filter(e => typeof e.cents === 'number')
  const global = measured.length >= 3 ? median(measured.map(e => e.cents!)) : 0
  return events.map(e => {
    const mid = (e.startTime + e.endTime) / 2
    const near = measured.filter(m => Math.abs((m.startTime + m.endTime) / 2 - mid) <= TUNING_WINDOW).map(m => m.cents!)
    return near.length >= 3 ? median(near) : global
  })
}

/**
 * Turn detector output into a clean monophonic line. Deterministic, order of passes matters:
 *  1. drop quiet detections
 *  2. correct the singer's LOCAL tuning offset (uniformly 40¢ flat, or drifting, still lands right)
 *  3. force monophony (trim overlaps)
 *  4. merge detector fragments (same-pitch micro-gaps that weren't re-attacked; ±1 semitone slivers)
 *  5. fix octave BLIPS (short, isolated)
 *  6. drop notes shorter than half a sixteenth (absorbed by a contiguous predecessor)
 */
export function cleanNotes(events: PitchEvent[], opts: CleanOptions): CleanNote[] {
  const minAmp = opts.minAmplitude ?? 0.25
  const loud = events.filter(e => e.amplitude >= minAmp && e.endTime > e.startTime)

  // 2. tuning offset
  const shift = tuningOffsets(loud)
  let notes = loud
    .map((e, i) => ({
      startSec: e.startTime,
      endSec: e.endTime,
      midi: Math.round(e.midiNote + ((e.cents ?? 0) - shift[i]) / 100),
      confidence: e.amplitude,
      reattack: !!e.reattack,
    }))
    .sort((a, b) => a.startSec - b.startSec)

  // 3. monophony. Two detections that mostly coincide are one sung note plus a harmonic/ghost:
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

  // 4. merge fragments (repeat until stable — merging can create new neighbours). A same-pitch
  //    note the detector flagged as RE-ATTACKED is a repeated note, however small the gap.
  let changed = true
  while (changed) {
    changed = false
    const out: typeof notes = []
    for (const n of notes) {
      const prev = out.at(-1)
      if (prev) {
        const gap = n.startSec - prev.endSec
        const dp = Math.abs(n.midi - prev.midi)
        const lenPrev = prev.endSec - prev.startSec
        const lenCur = n.endSec - n.startSec
        if ((dp === 0 && gap < MERGE_GAP_SAME && !n.reattack) || (dp === 1 && gap < MERGE_GAP_WOBBLE && Math.min(lenPrev, lenCur) < WOBBLE_MAX_LEN)) {
          // The longer segment owns the pitch (duration-weighted median of two).
          prev.midi = lenCur > lenPrev ? n.midi : prev.midi
          prev.endSec = n.endSec
          prev.confidence = Math.max(prev.confidence, n.confidence)
          changed = true
          continue
        }
      }
      out.push({ ...n })
    }
    notes = out
  }

  // 5. octave errors: a SHORT isolated note ~an octave from BOTH neighbours, which agree with each
  //    other. Long notes are left alone — a melody may genuinely leap an octave and back (69-57-69).
  for (let i = 1; i + 1 < notes.length; i++) {
    const a = notes[i - 1].midi, b = notes[i].midi, c = notes[i + 1].midi
    const len = notes[i].endSec - notes[i].startSec
    if (len < OCTAVE_BLIP_MAX && Math.abs(a - c) <= 5 && Math.abs(b - a) >= 11 && Math.abs(b - c) >= 11) {
      notes[i].midi += b > a ? -12 : 12
    }
  }

  // 6. minimum length: half a sixteenth at the tempo
  const minLen = 60 / opts.tempo / 8
  const kept: CleanNote[] = []
  for (const n of notes) {
    if (n.endSec - n.startSec >= minLen) { kept.push({ startSec: n.startSec, endSec: n.endSec, midi: n.midi, confidence: n.confidence }); continue }
    const prev = kept.at(-1)
    if (prev && n.startSec - prev.endSec < MERGE_GAP_WOBBLE) prev.endSec = n.endSec
  }

  return kept
}
