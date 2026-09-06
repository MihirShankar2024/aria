/**
 * The one place that turns in-memory data into a file on the user's disk.
 *
 * Every exporter produces bytes or text and hands them here; nothing else in the app touches
 * `URL.createObjectURL` or a synthetic anchor. `showSaveFilePicker` is deliberately NOT used —
 * Safari and Firefox still lack it, and the anchor path works everywhere.
 */
import type { Score } from '../../types/score'

export function downloadFile(data: string | Uint8Array | Blob, filename: string, mime: string): void {
  // A Uint8Array may be a VIEW onto a larger buffer, so `data.buffer` can carry bytes either side
  // of the actual payload. Slicing to the view's own range keeps the file exact no matter how the
  // producer allocated it.
  const toPart = (value: string | Uint8Array): BlobPart =>
    typeof value === 'string'
      ? value
      : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer

  const blob = data instanceof Blob ? data : new Blob([toPart(data)], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Revoking synchronously can cancel the download in some browsers; defer a tick.
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** Slugify a score title into a safe filename stem. Falls back to "score" when it slugs to nothing. */
export function slugifyTitle(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')   // strip combining accents
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  return slug || 'score'
}

/** `scoreFilename(score, 'mid')` → "my-piece.mid". `ext` is given without a leading dot. */
export function scoreFilename(score: Score, ext: string): string {
  return `${slugifyTitle(score.title)}.${ext}`
}
