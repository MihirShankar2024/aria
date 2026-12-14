/** Dev: per-frame pitch candidates of a saved take between two times, with and without click masking. */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { readWav } from './wav'
import { frameEnergyDb, frameToTime, prepareFrames } from '../../src/lib/transcription/contour'
import { clickSchedule } from '../../src/lib/transcription/clicks'

const [file, fromS, toS] = process.argv.slice(2)
const SR = 22050
const bytes = new Uint8Array(fs.readFileSync(file))
const pcm = readWav(bytes, SR)
const meta = JSON.parse(fs.readFileSync(file.replace(/\.wav$/i, '.json'), 'utf8'))
const post = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '.cache', `wav-${createHash('sha1').update(bytes).digest('hex').slice(0, 10)}.json`), 'utf8'))
const energyDb = frameEnergyDb(pcm, post.frames.length)
const clicks = clickSchedule({ beatZeroSec: meta.beatZeroSec, beatSec: 60 / meta.tempo, clicksPerBar: meta.timeSig?.beats ?? 4, durationSec: pcm.length / SR })
const masked = prepareFrames({ ...post, energyDb, clicks })
const plain = prepareFrames({ ...post, energyDb })
const fmt = (cs: { p: number; s: number }[]) => cs.map(c => `${c.p.toFixed(2)}/${c.s.toFixed(2)}`).join(' ').padEnd(44)
for (let t = 0; t < post.frames.length; t++) {
  const sec = frameToTime(t)
  if (sec < +fromS || sec > +toS) continue
  console.log(`${sec.toFixed(3)}  plain ${fmt(plain.cands[t])} masked ${fmt(masked.cands[t])}`)
}
