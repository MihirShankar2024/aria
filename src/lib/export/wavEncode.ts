/**
 * Float PCM → 16-bit RIFF/WAVE bytes.
 *
 * Deliberately free of any Web Audio type so it can be unit-tested in node: it takes plain
 * Float32Array channels. 16-bit PCM is the universally readable choice — QuickTime, Music, Finder
 * previews and every DAW open it without a codec.
 */

export const WAV_MIME = 'audio/wav'
export const WAV_EXT = 'wav'

const BYTES_PER_SAMPLE = 2
const PCM_FORMAT = 1

/** Clamp to [-1, 1] and scale to signed 16-bit. -32768 and 32767 are the honest endpoints. */
function toInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample))
  return clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff
}

/**
 * @param channels One Float32Array per channel; all must be the same length.
 * @param sampleRate Frames per second (e.g. 44100).
 */
export function encodeWav(channels: Float32Array[], sampleRate: number): Uint8Array {
  if (channels.length === 0) throw new Error('encodeWav needs at least one channel')
  const frames = channels[0].length
  if (channels.some(c => c.length !== frames)) throw new Error('encodeWav channels must be equal length')

  const channelCount = channels.length
  const blockAlign = channelCount * BYTES_PER_SAMPLE
  const dataBytes = frames * blockAlign
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)

  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }

  ascii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)   // chunk size = everything after this field
  ascii(8, 'WAVE')

  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)              // fmt chunk body size for PCM
  view.setUint16(20, PCM_FORMAT, true)
  view.setUint16(22, channelCount, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)   // byte rate
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, BYTES_PER_SAMPLE * 8, true)

  ascii(36, 'data')
  view.setUint32(40, dataBytes, true)

  // Interleaved frames: L R L R … — the order WAVE requires.
  let offset = 44
  for (let frame = 0; frame < frames; frame++) {
    for (let c = 0; c < channelCount; c++) {
      view.setInt16(offset, toInt16(channels[c][frame]), true)
      offset += BYTES_PER_SAMPLE
    }
  }

  return new Uint8Array(buffer)
}

/**
 * Default peak for a normalized export: ≈ -1 dBFS, leaving a little headroom so no resampler or
 * lossy re-encode downstream clips the peak back.
 */
export const DEFAULT_PEAK = 0.89

/**
 * Scale every channel by ONE factor so the loudest sample lands on `targetPeak`.
 *
 * A raw render of the sampler peaks around -20 dBFS, which sounds broken next to any other audio
 * the listener plays. Because a single factor is applied across all channels and the whole file,
 * relative dynamics — the p against the ff, the accent against its neighbours — are preserved
 * exactly; only the absolute level changes.
 *
 * Silence is returned untouched rather than amplified into noise.
 */
export function normalizePeak(channels: Float32Array[], targetPeak = DEFAULT_PEAK): Float32Array[] {
  let peak = 0
  for (const channel of channels)
    for (const sample of channel) {
      const magnitude = Math.abs(sample)
      if (magnitude > peak) peak = magnitude
    }

  if (peak === 0 || !Number.isFinite(peak)) return channels
  const gain = targetPeak / peak
  return channels.map(channel => {
    const out = new Float32Array(channel.length)
    for (let i = 0; i < channel.length; i++) out[i] = channel[i] * gain
    return out
  })
}
