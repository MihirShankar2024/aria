import { describe, it, expect } from 'vitest'
import { serializeNative, parseNative, ARIA_FILE_VERSION } from './native'
import { buildExportFixture } from './__fixtures__/score'

describe('native .aria format', () => {
  it('round-trips a score losslessly', () => {
    const score = buildExportFixture()
    const restored = parseNative(serializeNative(score))
    // The whole point of the native format: byte-identical, including ties, tuplets and annotations.
    expect(restored).toEqual(score)
    expect(JSON.stringify(restored)).toBe(JSON.stringify(score))
  })

  it('preserves the things the other formats lose', () => {
    const restored = parseNative(serializeNative(buildExportFixture()))
    const trumpet = restored.parts[0]
    expect(trumpet.ties?.map(t => t.id)).toEqual(['tie1', 'slur1'])
    expect(trumpet.annotations?.map(a => a.kind)).toEqual(['glyph', 'line'])
    expect(trumpet.measures[0].tuplets?.[0]).toMatchObject({ played: 3, inSpaceOf: 2 })
    expect(restored.parts[1].grandStaffPartnerId).toBe('pnob')
  })

  it('writes a versioned envelope', () => {
    const parsed = JSON.parse(serializeNative(buildExportFixture()))
    expect(parsed.format).toBe('aria-score')
    expect(parsed.version).toBe(ARIA_FILE_VERSION)
    expect(typeof parsed.savedAt).toBe('string')
  })

  it('rejects files it cannot read, with a readable message', () => {
    expect(() => parseNative('not json')).toThrow(/valid JSON/)
    expect(() => parseNative('{"format":"something-else"}')).toThrow(/not an Aria score/)
    expect(() => parseNative('{"format":"aria-score"}')).toThrow(/no version/)
    expect(() => parseNative('{"format":"aria-score","version":1}')).toThrow(/no score/)
    expect(() => parseNative('{"format":"aria-score","version":1,"score":{}}')).toThrow(/missing its parts/)
  })

  it('refuses a file from a newer Aria', () => {
    const future = JSON.stringify({ format: 'aria-score', version: ARIA_FILE_VERSION + 1, score: {} })
    expect(() => parseNative(future)).toThrow(/newer version/)
  })
})
