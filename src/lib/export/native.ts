/**
 * Aria's native document format — the only LOSSLESS round-trip we have.
 *
 * `Score` is a pure JSON tree (no classes, no cycles, every cross-reference a string id), so the
 * format is just the score under a version envelope. This matters because the other formats all
 * lose something: the MusicXML parser drops ties and annotations, and MIDI keeps no notation at all.
 *
 * The envelope (not a bare `Score`) exists so a future schema change can be detected and migrated
 * rather than silently mis-read. Bump `ARIA_FILE_VERSION` whenever `Score` changes shape
 * incompatibly, and add a migration branch in `parseNative`.
 */
import type { Score } from '../../types/score'

export const ARIA_FILE_FORMAT = 'aria-score'
export const ARIA_FILE_VERSION = 1
export const ARIA_FILE_EXT = 'aria'
export const ARIA_FILE_MIME = 'application/json'

export interface AriaFile {
  format: typeof ARIA_FILE_FORMAT
  version: number
  savedAt: string   // ISO 8601
  score: Score
}

export function serializeNative(score: Score): string {
  const file: AriaFile = {
    format: ARIA_FILE_FORMAT,
    version: ARIA_FILE_VERSION,
    savedAt: new Date().toISOString(),
    score,
  }
  return JSON.stringify(file, null, 2)
}

/**
 * Parse a `.aria` file back into a `Score`. Throws a user-presentable `Error` on anything it can't
 * read — the caller surfaces the message directly, so keep the wording plain.
 */
export function parseNative(text: string): Score {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error('This file is not valid JSON.')
  }

  if (typeof raw !== 'object' || raw === null) throw new Error('This file is not an Aria score.')
  const file = raw as Partial<AriaFile>

  if (file.format !== ARIA_FILE_FORMAT) throw new Error('This file is not an Aria score.')
  if (typeof file.version !== 'number') throw new Error('This Aria file has no version.')
  if (file.version > ARIA_FILE_VERSION) {
    throw new Error(`This file was saved by a newer version of Aria (format ${file.version}).`)
  }

  const score = file.score
  if (!score || typeof score !== 'object') throw new Error('This Aria file contains no score.')
  if (!Array.isArray(score.parts)) throw new Error('This Aria file is missing its parts.')

  return score
}
