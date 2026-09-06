/**
 * The export surface: one format registry, one `exportScore` call.
 *
 * Formats are described as data so the UI can render the picker straight from this list — adding a
 * format means adding an entry here and nothing else. PDF is deliberately NOT in this registry: it
 * is not a byte stream we produce but a browser print, so it is driven separately by the caller
 * (see `print.ts`).
 */
import type { Score } from '../../types/score'
import { downloadFile, scoreFilename } from './download'
import { serializeNative, ARIA_FILE_EXT, ARIA_FILE_MIME } from './native'
import { scoreToMidi, MIDI_EXT, MIDI_MIME } from './midi'
import { scoreToMxl, MXL_EXT, MXL_MIME } from './mxl'
import { scoreToMusicXML, MUSICXML_EXT, MUSICXML_MIME } from '../musicxml/serializer'
import { renderScoreToWav, WAV_EXT, WAV_MIME } from './wav'

export type ExportFormatId = 'aria' | 'musicxml' | 'mxl' | 'midi' | 'wav'

/** Progress for the one format that takes long enough to need it. */
export type ExportProgress = (stage: 'fetching' | 'rendering' | 'encoding', ratio: number) => void

export interface ExportFormat {
  id: ExportFormatId
  label: string
  /** One line explaining what this file is FOR — shown under the label in the picker. */
  hint: string
  extension: string
  mime: string
  /**
   * Audio rendering is asynchronous (it fetches instrument samples and renders offline), so every
   * builder is awaited. Returning null means "nothing to write" — an empty score — which the caller
   * reports rather than saving a silent file.
   */
  build: (score: Score, onProgress?: ExportProgress) => string | Uint8Array | null | Promise<string | Uint8Array | null>
  /** True for formats slow enough that the UI must show progress and disable the button. */
  slow?: boolean
}

export const EXPORT_FORMATS: ExportFormat[] = [
  {
    id: 'musicxml',
    label: 'MusicXML',
    hint: 'Open in MuseScore, Sibelius, Dorico or Finale.',
    extension: MUSICXML_EXT,
    mime: MUSICXML_MIME,
    build: scoreToMusicXML,
  },
  {
    id: 'mxl',
    label: 'Compressed MusicXML',
    hint: 'The same score, zipped. Smaller, and read everywhere MusicXML is.',
    extension: MXL_EXT,
    mime: MXL_MIME,
    build: scoreToMxl,
  },
  {
    id: 'midi',
    label: 'MIDI',
    hint: 'Playback only — pitches and timing, no notation. For a DAW.',
    extension: MIDI_EXT,
    mime: MIDI_MIME,
    build: scoreToMidi,
  },
  {
    id: 'aria',
    label: 'Aria score',
    hint: 'Aria’s own format. The only one that saves everything exactly.',
    extension: ARIA_FILE_EXT,
    mime: ARIA_FILE_MIME,
    build: serializeNative,
  },
  {
    id: 'wav',
    label: 'Audio (WAV)',
    hint: 'Renders the score to audio, exactly as the Play button sounds it.',
    extension: WAV_EXT,
    mime: WAV_MIME,
    build: (score, onProgress) => renderScoreToWav(score, { onProgress }),
    slow: true,
  },
]

export function findExportFormat(id: ExportFormatId): ExportFormat {
  const format = EXPORT_FORMATS.find(f => f.id === id)
  if (!format) throw new Error(`Unknown export format: ${id}`)
  return format
}

/**
 * Build and download the score in one format. `filenameStem` overrides the slugified title; the
 * extension always comes from the format so a file cannot be mislabelled.
 */
export async function exportScore(
  score: Score,
  id: ExportFormatId,
  filenameStem?: string,
  onProgress?: ExportProgress,
): Promise<void> {
  const format = findExportFormat(id)
  const data = await format.build(score, onProgress)
  if (data === null) throw new Error('There is nothing to export yet — this score has no notes.')
  const name = filenameStem?.trim()
    ? `${filenameStem.trim()}.${format.extension}`
    : scoreFilename(score, format.extension)
  downloadFile(data, name, format.mime)
}

export { downloadFile, scoreFilename } from './download'
export { serializeNative, parseNative } from './native'
