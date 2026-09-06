import { describe, it, expect } from 'vitest'
import { unzipSync, strFromU8 } from 'fflate'
import { scoreToMxl } from './mxl'
import { buildExportFixture } from './__fixtures__/score'

describe('compressed MusicXML (.mxl)', () => {
  it('is a zip holding the mimetype, manifest and score', () => {
    const entries = unzipSync(scoreToMxl(buildExportFixture()))
    expect(Object.keys(entries).sort()).toEqual(['META-INF/container.xml', 'mimetype', 'score.xml'])
    expect(strFromU8(entries['mimetype'])).toBe('application/vnd.recordare.musicxml')
  })

  it('points the manifest at the score file it actually contains', () => {
    const entries = unzipSync(scoreToMxl(buildExportFixture()))
    const container = strFromU8(entries['META-INF/container.xml'])
    const match = container.match(/full-path="([^"]+)"/)
    expect(match).not.toBeNull()
    expect(entries[match![1]]).toBeDefined()
  })

  it('stores the mimetype uncompressed, as readers expect', () => {
    const bytes = scoreToMxl(buildExportFixture())
    // Local file header: signature, then compression method at offset 8 (0 = stored).
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04])
    expect(bytes[8] | (bytes[9] << 8)).toBe(0)
    // ...and it must be the FIRST entry.
    const nameLength = bytes[26] | (bytes[27] << 8)
    expect(strFromU8(bytes.slice(30, 30 + nameLength))).toBe('mimetype')
  })

  it('round-trips to the same XML the plain exporter produces', async () => {
    const entries = unzipSync(scoreToMxl(buildExportFixture()))
    const { scoreToMusicXML } = await import('../musicxml/serializer')
    // encoding-date is the only volatile field, and both are generated in the same run.
    expect(strFromU8(entries['score.xml'])).toBe(scoreToMusicXML(buildExportFixture()))
  })

  it('actually compresses the payload', () => {
    const score = buildExportFixture()
    const zipped = scoreToMxl(score)
    const entries = unzipSync(zipped)
    expect(zipped.length).toBeLessThan(entries['score.xml'].length)
  })
})
