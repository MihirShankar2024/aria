import type { Posteriors } from '../contour'

/**
 * Real Basic Pitch output for a few synthetic takes (written by `pnpm eval:transcription
 * --fixtures …`), so tests exercise the decoder on genuine model posteriors without running the
 * model. Binary layout (little-endian): u32 meta length, meta JSON, padding to 4, f32 energyDb[T],
 * then u8 frames[T×88], onsets[T×88], contours[T×264] scaled to 0…255. Eight bits (steps of 0.004)
 * is far finer than any threshold the decoder uses, and keeps each take to ~140 KB gzipped.
 */
export interface FixtureMeta {
  beatZeroSec: number
  /** Ground truth: written values in sixteenths, `rest` = trailing rest inside `units`. */
  take: { name: string; bpm: number; notes: { midi: number; units: number; rest?: number }[]; startUnits?: number }
}
export type Fixture = Posteriors & FixtureMeta & { energyDb: Float32Array }

const WIDTHS = [88, 88, 264] as const

export function encodeFixture(f: Omit<Posteriors, 'energyDb'> & FixtureMeta & { energyDb: ArrayLike<number> }): Uint8Array {
  const T = f.frames.length
  const meta = new TextEncoder().encode(JSON.stringify({ T, beatZeroSec: f.beatZeroSec, take: f.take }))
  const head = 4 + meta.length + ((4 - (meta.length % 4)) % 4)
  const out = new Uint8Array(head + 4 * T + T * (88 + 88 + 264))
  const view = new DataView(out.buffer)
  view.setUint32(0, meta.length, true)
  out.set(meta, 4)
  let o = head
  for (let t = 0; t < T; t++, o += 4) view.setFloat32(o, f.energyDb[t], true)
  for (const rows of [f.frames, f.onsets, f.contours]) {
    for (const row of rows) for (const v of row) out[o++] = Math.round(Math.max(0, Math.min(1, v)) * 255)
  }
  return out
}

export function decodeFixture(bytes: Uint8Array): Fixture {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const metaLen = view.getUint32(0, true)
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + metaLen))) as FixtureMeta & { T: number }
  const T = meta.T
  let o = 4 + metaLen + ((4 - (metaLen % 4)) % 4)
  const energyDb = new Float32Array(T)
  for (let t = 0; t < T; t++, o += 4) energyDb[t] = view.getFloat32(o, true)
  const [frames, onsets, contours] = WIDTHS.map(w => Array.from({ length: T }, () => {
    const row = new Array<number>(w)
    for (let j = 0; j < w; j++) row[j] = bytes[o++] / 255
    return row
  }))
  return { frames, onsets, contours, energyDb, beatZeroSec: meta.beatZeroSec, take: meta.take }
}
