import * as fs from 'node:fs'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import type { Posteriors } from '../../src/lib/transcription/contour'

/** The bundled Basic Pitch model, run on tfjs's CPU backend in Node (~2× real time). */
const root = path.resolve(import.meta.dirname, '../..')
const require = createRequire(import.meta.url)
const bpRequire = createRequire(require.resolve('@spotify/basic-pitch/package.json'))
const tf = bpRequire('@tensorflow/tfjs')
const { BasicPitch } = bpRequire('./cjs/index.js')

let model: { evaluateModel: (pcm: Float32Array, cb: (f: number[][], o: number[][], c: number[][]) => void, p: (x: number) => void) => Promise<void> } | null = null

async function load() {
  const dir = path.join(root, 'public/models/basic-pitch')
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'model.json'), 'utf8'))
  const bin = fs.readFileSync(path.join(dir, 'group1-shard1of1.bin'))
  const weightData = bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength)
  const handler = tf.io.fromMemory({
    modelTopology: json.modelTopology, weightSpecs: json.weightsManifest[0].weights, weightData,
    format: json.format, generatedBy: json.generatedBy, convertedBy: json.convertedBy,
  })
  await tf.setBackend('cpu')
  return new BasicPitch(tf.loadGraphModel(handler))
}

export async function runModel(pcm: Float32Array): Promise<Omit<Posteriors, 'energyDb'>> {
  model ??= await load()
  const frames: number[][] = [], onsets: number[][] = [], contours: number[][] = []
  await model.evaluateModel(pcm, (f, o, c) => { frames.push(...f); onsets.push(...o); contours.push(...c) }, () => {})
  return { frames, onsets, contours }
}
