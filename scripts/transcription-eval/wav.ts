/**
 * Read a WAV (16-bit PCM or 32-bit float, any channel count / rate) as mono at `rate`, for running
 * real takes saved with the dialog's dev "Save take" button through the eval.
 */
export function readWav(bytes: Uint8Array, rate: number): Float32Array {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4))
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF/WAVE file')
  let fmt = 0, channels = 0, srcRate = 0, bits = 0
  let data: [number, number] | null = null
  for (let o = 12; o + 8 <= bytes.length;) {
    const id = tag(o), size = v.getUint32(o + 4, true)
    if (id === 'fmt ') {
      fmt = v.getUint16(o + 8, true); channels = v.getUint16(o + 10, true)
      srcRate = v.getUint32(o + 12, true); bits = v.getUint16(o + 22, true)
      if (fmt === 0xfffe) fmt = v.getUint16(o + 32, true)   // WAVE_FORMAT_EXTENSIBLE: sub-format
    } else if (id === 'data') data = [o + 8, Math.min(size, bytes.length - o - 8)]
    o += 8 + size + (size & 1)
  }
  if (!data || !channels) throw new Error('WAV has no fmt/data chunk')
  const bps = bits / 8
  const frames = Math.floor(data[1] / (bps * channels))
  const mono = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    let s = 0
    for (let c = 0; c < channels; c++) {
      const o = data[0] + (i * channels + c) * bps
      s += fmt === 3 ? v.getFloat32(o, true) : bits === 16 ? v.getInt16(o, true) / 0x8000 : v.getInt32(o, true) / 0x80000000
    }
    mono[i] = s / channels
  }
  return resample(mono, srcRate, rate)
}

/** Windowed-sinc resampler (low-passed at the lower Nyquist, so downsampling doesn't alias). */
function resample(x: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return x
  const ratio = to / from
  const cutoff = Math.min(1, ratio)
  const half = Math.ceil(16 / cutoff)
  const out = new Float32Array(Math.floor(x.length * ratio))
  for (let n = 0; n < out.length; n++) {
    const c = n / ratio
    const i0 = Math.floor(c)
    let s = 0
    for (let i = i0 - half + 1; i <= i0 + half; i++) {
      if (i < 0 || i >= x.length) continue
      const d = c - i
      const w = 0.5 + 0.5 * Math.cos((Math.PI * d) / half)
      const sinc = d === 0 ? 1 : Math.sin(Math.PI * cutoff * d) / (Math.PI * cutoff * d)
      s += x[i] * cutoff * sinc * w
    }
    out[n] = s
  }
  return out
}
