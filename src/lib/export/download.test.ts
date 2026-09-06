// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { downloadFile, slugifyTitle, scoreFilename } from './download'
import type { Score } from '../../types/score'

/**
 * Capture the bytes handed to the Blob constructor. jsdom's Blob has no `arrayBuffer()`, so the
 * constructor itself is stubbed — which is also the most direct assertion: it checks exactly what
 * downloadFile decided to write.
 */
function captureBlobBytes(run: () => void): Uint8Array {
  let captured: Uint8Array | undefined
  const RealBlob = globalThis.Blob
  const realCreate = URL.createObjectURL
  class FakeBlob {
    constructor(parts: (string | ArrayBuffer)[]) {
      const part = parts[0]
      captured = typeof part === 'string'
        ? new TextEncoder().encode(part)
        : new Uint8Array(part)
    }
  }
  globalThis.Blob = FakeBlob as unknown as typeof Blob
  URL.createObjectURL = () => 'blob:test'
  URL.revokeObjectURL = () => {}
  try {
    run()
  } finally {
    globalThis.Blob = RealBlob
    URL.createObjectURL = realCreate
  }
  if (!captured) throw new Error('no Blob was constructed')
  return captured
}

beforeEach(() => {
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
})

describe('downloadFile', () => {
  it('writes exactly the bytes it is given', () => {
    const bytes = new Uint8Array([0x4d, 0x54, 0x68, 0x64, 0x00, 0xff])
    const written = captureBlobBytes(() => downloadFile(bytes, 'x.mid', 'audio/midi'))
    expect(Array.from(written)).toEqual(Array.from(bytes))
  })

  it('writes only the view when handed a slice of a larger buffer', () => {
    // A Uint8Array can be a window onto a bigger ArrayBuffer. Passing `.buffer` straight to Blob
    // would emit the surrounding bytes too and corrupt the file — this is the regression guard.
    const backing = new Uint8Array([0xde, 0xad, 0x4d, 0x54, 0x68, 0x64, 0xbe, 0xef])
    const view = backing.subarray(2, 6)
    expect(view.byteOffset).toBe(2)
    const written = captureBlobBytes(() => downloadFile(view, 'x.mid', 'audio/midi'))
    expect(Array.from(written)).toEqual([0x4d, 0x54, 0x68, 0x64])
  })

  it('writes strings unchanged, including non-ASCII', () => {
    const written = captureBlobBytes(() => downloadFile('<score/>é', 'x.xml', 'text/xml'))
    expect(new TextDecoder().decode(written)).toBe('<score/>é')
  })
})

describe('filenames', () => {
  it('slugifies titles into safe stems', () => {
    expect(slugifyTitle('Fixture & "Test" Piece')).toBe('fixture-test-piece')
    expect(slugifyTitle('  Étude  No. 3 ')).toBe('etude-no-3')
    expect(slugifyTitle('!!!')).toBe('score')
    expect(slugifyTitle('')).toBe('score')
  })

  it('appends the extension to the slugified title', () => {
    const score = { title: 'My Piece' } as Score
    expect(scoreFilename(score, 'mid')).toBe('my-piece.mid')
  })
})
