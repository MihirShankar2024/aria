import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { readWav } from './wav'
import { detectNotes } from '../../src/lib/transcription/detect'
import { decodeMonophonic, frameEnergyDb, prepareFrames } from '../../src/lib/transcription/contour'
import { computeCues, fineLevelDb } from '../../src/lib/transcription/cues'

const SR = 22050
for (const file of process.argv.slice(2)) {
  const bytes = new Uint8Array(fs.readFileSync(file))
  const pcm = readWav(bytes, SR)
  const cache = path.join(import.meta.dirname, '.cache', `wav-${createHash('sha1').update(bytes).digest('hex').slice(0, 10)}.json`)
  const post = JSON.parse(fs.readFileSync(cache, 'utf8'))
  detectNotes(post, pcm)
  const t0 = performance.now()
  for (let i = 0; i < 5; i++) detectNotes(post, pcm)
  const ms = (performance.now() - t0) / 5
  console.log(`${path.basename(file)}: ${(pcm.length / SR).toFixed(1)} s audio, decode ${ms.toFixed(0)} ms → ${(ms / 1000 / (pcm.length / SR) * 60).toFixed(2)} s per 60 s`)
  const n = post.frames.length
  const lap = (name: string, f: () => unknown) => { const t = performance.now(); for (let i = 0; i < 5; i++) f(); console.log(`  ${name.padEnd(14)} ${((performance.now() - t) / 5).toFixed(0)} ms`) }
  const energyDb = frameEnergyDb(pcm, n)
  const fr = prepareFrames({ ...post, energyDb })
  lap('energy', () => frameEnergyDb(pcm, n))
  lap('prepareFrames', () => prepareFrames({ ...post, energyDb }))
  lap('fineLevel', () => fineLevelDb(pcm))
  lap('cues', () => computeCues(pcm, n, fr.pitch))
  lap('cues (no aper)', () => computeCues(pcm, n, new Float64Array(n).fill(NaN)))
  const cues = computeCues(pcm, n, fr.pitch)
  lap('decode', () => decodeMonophonic({ ...post, energyDb, cues }))
}
