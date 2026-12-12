import './tfjsWorkerShim'
import { BasicPitch, noteFramesToTime, addPitchBendsToNoteEvents, outputToNotesPoly } from '@spotify/basic-pitch'
import type { PitchEvent } from '../types/audio'

/**
 * Audio → raw note detections (Spotify Basic Pitch). Input must be mono Float32 at 22050 Hz.
 * Output is deliberately raw: monophony, tuning, fragment merging etc. happen in
 * lib/transcription/clean.ts where they are unit-tested.
 *
 * Messages in:  Float32Array
 * Messages out: { type: 'progress', progress } | { type: 'result', events } | { type: 'error', message }
 */

// Bundled with the app (public/models/basic-pitch) — no CDN dependency at runtime.
const MODEL_URL = new URL(`${import.meta.env.BASE_URL}models/basic-pitch/model.json`, self.location.origin).href
const model = new BasicPitch(MODEL_URL)

const CONTOUR_BINS_PER_SEMITONE = 3
const ONSET_THRESHOLD = 0.5
const FRAME_THRESHOLD = 0.3
const MIN_NOTE_FRAMES = 5      // ≈ 58 ms at 86 frames/s — short enough for fast 16ths; clean.ts drops blips

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

self.onmessage = async (e: MessageEvent<Float32Array>) => {
  try {
    const frames: number[][] = []
    const onsets: number[][] = []
    const contours: number[][] = []
    await model.evaluateModel(
      e.data,
      (f: number[][], o: number[][], c: number[][]) => { frames.push(...f); onsets.push(...o); contours.push(...c) },
      (progress: number) => self.postMessage({ type: 'progress', progress }),
    )

    // melodiaTrick follows the dominant contour, which suits a single sung line.
    const notes = noteFramesToTime(addPitchBendsToNoteEvents(
      contours,
      outputToNotesPoly(frames, onsets, ONSET_THRESHOLD, FRAME_THRESHOLD, MIN_NOTE_FRAMES, true, null, null, true),
    ))

    const events: PitchEvent[] = notes.map(n => ({
      midiNote: n.pitchMidi,
      startTime: n.startTimeSeconds,
      endTime: n.startTimeSeconds + n.durationSeconds,
      amplitude: n.amplitude,
      // Pitch bends are contour-bin offsets (3 per semitone) → median deviation in cents.
      ...(n.pitchBends?.length ? { cents: (median(n.pitchBends) * 100) / CONTOUR_BINS_PER_SEMITONE } : {}),
    }))
    self.postMessage({ type: 'result', events })
  } catch (err) {
    self.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}
