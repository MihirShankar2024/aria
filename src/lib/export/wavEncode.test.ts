import { describe, it, expect } from 'vitest'
import { encodeWav, normalizePeak, DEFAULT_PEAK } from './wavEncode'

/** Read the RIFF/WAVE header back the way a player would. */
function readHeader(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ascii = (o: number, n: number) => String.fromCharCode(...bytes.slice(o, o + n))
  return {
    riff: ascii(0, 4),
    riffSize: view.getUint32(4, true),
    wave: ascii(8, 4),
    fmt: ascii(12, 4),
    fmtSize: view.getUint32(16, true),
    audioFormat: view.getUint16(20, true),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    byteRate: view.getUint32(28, true),
    blockAlign: view.getUint16(32, true),
    bitsPerSample: view.getUint16(34, true),
    data: ascii(36, 4),
    dataSize: view.getUint32(40, true),
  }
}

const samplesOf = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: number[] = []
  for (let o = 44; o < bytes.length; o += 2) out.push(view.getInt16(o, true))
  return out
}

describe('encodeWav', () => {
  it('writes a canonical 16-bit PCM header', () => {
    const frames = 100
    const wav = encodeWav([new Float32Array(frames), new Float32Array(frames)], 44100)
    const h = readHeader(wav)
    expect(h.riff).toBe('RIFF')
    expect(h.wave).toBe('WAVE')
    expect(h.fmt).toBe('fmt ')
    expect(h.data).toBe('data')
    expect(h.fmtSize).toBe(16)
    expect(h.audioFormat).toBe(1)       // PCM
    expect(h.channels).toBe(2)
    expect(h.sampleRate).toBe(44100)
    expect(h.bitsPerSample).toBe(16)
    expect(h.blockAlign).toBe(4)        // 2 channels × 2 bytes
    expect(h.byteRate).toBe(44100 * 4)
  })

  it('declares sizes that match the actual byte count', () => {
    const wav = encodeWav([new Float32Array(50), new Float32Array(50)], 22050)
    const h = readHeader(wav)
    // A wrong size here is the single most common reason a player rejects a WAV.
    expect(wav.length).toBe(44 + h.dataSize)
    expect(h.riffSize).toBe(wav.length - 8)
    expect(h.dataSize).toBe(50 * 2 * 2)
  })

  it('interleaves channels as L R L R', () => {
    const left = Float32Array.from([1, 0, -1])
    const right = Float32Array.from([0, 1, 0])
    const s = samplesOf(encodeWav([left, right], 8000))
    expect(s).toEqual([32767, 0, 0, 32767, -32768, 0])
  })

  it('clamps out-of-range samples instead of wrapping', () => {
    // Wrapping would turn a loud passage into harsh noise; clamping just flattens the peak.
    const s = samplesOf(encodeWav([Float32Array.from([2, -2, 0.5])], 8000))
    // setInt16 truncates toward zero, so 0.5 * 32767 = 16383.5 lands on 16383.
    expect(s).toEqual([32767, -32768, Math.trunc(0.5 * 0x7fff)])
  })

  it('supports mono', () => {
    const h = readHeader(encodeWav([new Float32Array(10)], 48000))
    expect(h.channels).toBe(1)
    expect(h.blockAlign).toBe(2)
    expect(h.dataSize).toBe(20)
  })

  it('rejects malformed input', () => {
    expect(() => encodeWav([], 44100)).toThrow(/at least one channel/)
    expect(() => encodeWav([new Float32Array(4), new Float32Array(5)], 44100)).toThrow(/equal length/)
  })
})

describe('normalizePeak', () => {
  it('lifts the loudest sample to the target peak', () => {
    const [out] = normalizePeak([Float32Array.from([0.1, -0.05, 0.02])])
    expect(Math.max(...Array.from(out).map(Math.abs))).toBeCloseTo(DEFAULT_PEAK, 5)
  })

  it('preserves relative dynamics exactly', () => {
    // This is the whole justification for peak normalization over anything cleverer: a quiet note
    // must stay proportionally quiet against a loud one.
    const [out] = normalizePeak([Float32Array.from([0.2, 0.1, 0.05])])
    expect(out[0] / out[1]).toBeCloseTo(2, 5)
    expect(out[1] / out[2]).toBeCloseTo(2, 5)
  })

  it('uses one shared factor across channels, keeping the stereo image', () => {
    const [left, right] = normalizePeak([Float32Array.from([0.4]), Float32Array.from([0.2])])
    expect(left[0] / right[0]).toBeCloseTo(2, 5)
    expect(left[0]).toBeCloseTo(DEFAULT_PEAK, 5)
  })

  it('scales down a signal that would otherwise clip', () => {
    const [out] = normalizePeak([Float32Array.from([1.6, -0.8])])
    expect(out[0]).toBeCloseTo(DEFAULT_PEAK, 5)
    expect(Math.abs(out[1])).toBeLessThan(1)
  })

  it('leaves silence alone rather than amplifying noise', () => {
    const silence = new Float32Array(8)
    expect(Array.from(normalizePeak([silence])[0])).toEqual(Array.from(silence))
  })
})
