/**
 * Transcription eval: synthetic sung takes → real Basic Pitch model → the app's own detection and
 * `transcribe()` → compared with ground truth. Model output is cached in .cache/ (keyed by the
 * take's definition), so re-runs after a decoder/quantizer change take seconds.
 *
 *   pnpm eval:transcription [filter] [-v] [--fixtures name,name]
 *   pnpm eval:transcription --wav aria-take-….wav   (a real take from "Save take (dev)")
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { gzipSync } from 'fflate'
import { TAKES, SYNTH_VERSION, SR, synth, type Take } from './takes'
import { clickSchedule } from '../../src/lib/transcription/clicks'
import { readWav } from './wav'
import { renderSf, SF_TAKES, type SfTake } from './instruments'
import { runModel } from './model'
import { detectWithSource, type Detection } from '../../src/lib/transcription/detect'
import type { SourceSetting } from '../../src/lib/transcription/profiles'
import { frameEnergyDb, frameToTime, prepareFrames, type Posteriors } from '../../src/lib/transcription/contour'
import { computeCues } from '../../src/lib/transcription/cues'
import { calibrate, candidates, FEATURES, score, type BoundaryModel } from '../../src/lib/transcription/boundary'
import { cleanTake, transcribe } from '../../src/lib/transcription/pipeline'
import { addScore, emptyScore, f1, medianOf, ONSET_TOL, scoreBoundaries, type BoundaryScore } from './boundaries'
import { toUnits } from '../../src/lib/transcription/notate'
import { encodeFixture } from '../../src/lib/transcription/__fixtures__/fixture'

const here = import.meta.dirname
const cacheDir = path.join(here, '.cache')
const args = process.argv.slice(2)
const verbose = args.includes('-v')
const fixIdx = args.indexOf('--fixtures')
const fixtureNames = fixIdx >= 0 ? args[fixIdx + 1].split(',') : []
const filter = args.find((a, i) => !a.startsWith('-') && (fixIdx < 0 || i !== fixIdx + 1))
// --source=voice|wind|bowed|plucked forces a profile; --source=family forces each take's own family
const sourceArg = args.find(a => a.startsWith('--source='))?.slice(9) ?? 'auto'
const sourceFor = (fam?: string): SourceSetting => (sourceArg === 'family' ? (fam ?? 'voice') : sourceArg) as SourceSetting
const fmtStats = (d: Detection) => d.stats ? `decay ${d.stats.decayDbPerSec.toFixed(1)} dB/s, wobble ${d.stats.wobbleCents.toFixed(0)}¢ over ${d.stats.notes} notes` : ''

const keyOf = (t: Take) => createHash('sha1').update(`v${SYNTH_VERSION}:` + JSON.stringify(t, (_, v) => (typeof v === 'function' ? v.toString() : v))).digest('hex').slice(0, 10)

async function posteriors(take: Take, pcm: Float32Array): Promise<Omit<Posteriors, 'energyDb'>> {
  fs.mkdirSync(cacheDir, { recursive: true })
  const file = path.join(cacheDir, `${take.name}-${keyOf(take)}.json`)
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'))
  const t0 = Date.now()
  const post = await runModel(pcm)
  fs.writeFileSync(file, JSON.stringify(post))
  console.error(`  model: ${take.name} ${post.frames.length} frames in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
  return post
}

function edit<T>(a: T[], b: T[]) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}

const pad = (s: string | number, n: number) => String(s).padStart(n)

const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']
const noteName = (m: number) => `${NAMES[m % 12]}${Math.floor(m / 12) - 1}`

/** A real take saved by the dialog's "Save take (dev)": its .json sidecar supplies the settings. */
async function runWav(file: string) {
  const bytes = new Uint8Array(fs.readFileSync(file))
  const metaFile = file.replace(/\.wav$/i, '.json')
  const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {}
  const pcm = readWav(bytes, SR)
  fs.mkdirSync(cacheDir, { recursive: true })
  const cache = path.join(cacheDir, `wav-${createHash('sha1').update(bytes).digest('hex').slice(0, 10)}.json`)
  const post = fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache, 'utf8')) : await runModel(pcm)
  if (!fs.existsSync(cache)) fs.writeFileSync(cache, JSON.stringify(post))
  const settings = {
    tempo: meta.tempo ?? 100, timeSig: meta.timeSig ?? { beats: 4, beatType: 4 },
    keySig: meta.keySig ?? { fifths: 0, mode: 'major' }, grid: meta.grid ?? 1,
  }
  // a take recorded with the click (beatZeroSec saved) heard it from the count-in on
  const clicks = typeof meta.beatZeroSec === 'number'
    ? clickSchedule({ beatZeroSec: meta.beatZeroSec, beatSec: 60 / settings.tempo, clicksPerBar: settings.timeSig.beats, durationSec: pcm.length / SR })
    : undefined
  const det = detectWithSource(post, pcm, args.includes('--no-clicks') ? undefined : clicks, sourceFor())
  const raw = det.events
  console.log(`source ${det.source}${det.stats ? ` (auto: ${fmtStats(det)})` : ''}`)
  if (args.includes('--cands')) {
    const energyDb = frameEnergyDb(pcm, post.frames.length)
    const fr = prepareFrames({ ...post, energyDb, clicks })
    const cues = computeCues(pcm, post.frames.length, fr.pitch)
    const cs = candidates({ onsets: post.onsets, salience: fr.salience, pitch: fr.pitch, level: fr.energyDb!, cues, voicedSalience: 0.3, clicks, timeOf: frameToTime })
    console.log(`candidates (p ≥ 0.2), per-take threshold ${calibrate(cs).toFixed(2)}`)
    console.log(`  time    p     ${FEATURES.map(f => f.slice(0, 7).padStart(7)).join(' ')}`)
    for (const c of cs) if (c.p >= 0.2) console.log(`  ${frameToTime(c.t).toFixed(2).padStart(5)}  ${c.p.toFixed(2)}  ${c.x.map(v => v.toFixed(2).padStart(7)).join(' ')}`)
  }
  const t = transcribe(raw, meta.beatZeroSec ?? null, settings)
  console.log(`${path.basename(file)}: ${(pcm.length / SR).toFixed(1)} s, tempo ${settings.tempo}, key ${settings.keySig.fifths} ${settings.keySig.mode}, beatZero ${meta.beatZeroSec ?? 'none'}`)
  console.log('raw   (start-end s, cents vs ET / vs take tuning, R = re-attack, S = slurred in)')
  for (const e of raw) {
    const flags = `${e.reattack ? 'R' : ''}${e.slurredIn ? 'S' : ''}`
    console.log(`  ${e.startTime.toFixed(2)}-${e.endTime.toFixed(2)} ${noteName(e.midiNote).padEnd(4)} ${pad(e.cents ?? '', 4)} ${pad(e.relCents ?? '', 4)} ${(1000 * (e.endTime - e.startTime)).toFixed(0).padStart(5)} ms ${flags}`)
  }
  console.log(`notes (16th units from bar start) — tempo ${t.detectedTempo ?? '?'}, score starts ${t.scoreStartSec.toFixed(2)} s`)
  console.log('  ' + t.events.map(e => `${toUnits(e.onset)}:${toUnits(e.length)}@${noteName(e.pitches[0].midi)}`).join(' '))
  // "Save take (dev)" stores the preview as the user corrected it: score against that
  const corrected = (meta.corrected as [number, number, number | null][] | undefined)?.filter(c => c[2] !== null)
  if (corrected?.length) {
    const got = t.events.map(e => ({ on: toUnits(e.onset), len: toUnits(e.length), midi: e.pitches[0].midi }))
    // the preview may sit an octave or two away (target instrument range): compare at the best whole-octave offset
    const shift = 12 * Math.round(((corrected.reduce((s, c) => s + c[2]!, 0) / corrected.length) - (got.reduce((s, g) => s + g.midi, 0) / Math.max(1, got.length))) / 12)
    const want = corrected.map(c => ({ on: c[0] - corrected[0][0], len: c[1], midi: c[2]! - shift }))
    const same = got.length === want.length
    const on = same ? got.filter((g, i) => g.on - got[0].on === want[i].on).length : NaN
    const len = same ? got.filter((g, i) => i === got.length - 1 || g.len === want[i].len).length : NaN
    console.log(`vs your corrections: ${got.length}/${want.length} notes, pitch edits ${edit(got.map(g => g.midi), want.map(w => w.midi))}` +
      (same ? `, onsets ${on}/${want.length}, lengths ${len}/${want.length}` : ''))
    console.log('  want ' + want.map(w => `${w.on}:${w.len}@${noteName(w.midi)}`).join(' '))
  }
}

const boundaryCols = (b: BoundaryScore) => {
  const off = medianOf(b.offsetErrs), on = medianOf(b.onsetErrs)
  const ms = (x: number) => Number.isNaN(x) ? '-' : Math.round(x * 1000)
  return `${pad(f1(b).toFixed(3), 6)} ${pad(ms(on), 5)} ${pad(ms(off), 6)} ${pad(`${b.edge.attack}/${b.edge.release}/${b.edge.middle}/${b.edge.spurious}`, 9)} ${pad(b.repeats ? `${b.repeatHits}/${b.repeats}` : '-', 6)}`
}
const BOUNDARY_HEAD = `${pad('F1', 6)} ${pad('on ms', 5)} ${pad('off ms', 6)} ${pad('edg a/r/m/s', 9)} ${pad('reps', 6)}`

/** A take synthesised with click bleed: the schedule the app would pass (it knows its own click). */
const takeClicks = (take: Take, beatZeroSec: number, pcm: Float32Array) => take.click
  ? clickSchedule({ beatZeroSec, beatSec: 60 / take.bpm, clicksPerBar: take.timeSig?.beats ?? 4, durationSec: pcm.length / SR })
  : undefined

/**
 * --fit: label every boundary candidate of every take (positive = within ±40 ms of a truth onset
 * that was ARTICULATED; slurred pitch changes, vibrato, tremolo, breathiness are negatives), fit
 * the logistic boundary model, report leave-one-family-out precision/recall, write boundaryModel.ts.
 */
async function fit() {
  const rows: { x: number[]; y: number; fam: string; take: string }[] = []
  for (const take of [...TAKES, ...SF_TAKES]) {
    if (filter && !take.name.includes(filter)) continue
    const { pcm, truth, beatZeroSec } = 'sf' in take ? await renderSf(take as SfTake) : synth(take)
    const post = await posteriors(take, pcm)
    const energyDb = frameEnergyDb(pcm, post.frames.length)
    const clicks = takeClicks(take, beatZeroSec, pcm)
    const fr = prepareFrames({ ...post, energyDb, clicks })
    const cues = computeCues(pcm, post.frames.length, fr.pitch)
    const cs = candidates({ onsets: post.onsets, salience: fr.salience, pitch: fr.pitch, level: fr.energyDb!, cues, voicedSalience: 0.3, clicks, timeOf: frameToTime })
    for (const c of cs) {
      const tc = frameToTime(c.t)
      const y = truth.some(n => n.articulated && Math.abs(n.start - tc) <= 0.04) ? 1 : 0
      rows.push({ x: c.x, y, fam: take.family ?? 'voice', take: take.name })
    }
  }
  if (args.includes('--cands')) {
    console.log(`${'take'.padEnd(22)} lbl   p      ${FEATURES.map(f => f.slice(0, 7).padStart(7)).join(' ')}`)
    for (const r of rows) console.log(`${r.take.slice(0, 22).padEnd(22)} ${r.y}  ${score(r.x).toFixed(2)}  ${r.x.map(v => v.toFixed(2).padStart(7)).join(' ')}`)
    return
  }
  const pos = rows.filter(r => r.y).length
  console.log(`${rows.length} candidates, ${pos} articulations`)
  const trainOn = (rs: typeof rows) => mlp(rs.map(r => r.x), rs.map(r => r.y))
  const evalOn = (m: BoundaryModel, rs: typeof rows) => {
    let tp = 0, fp = 0, fn = 0
    for (const r of rs) { const p = score(r.x, m) >= 0.5; if (p && r.y) tp++; else if (p) fp++; else if (r.y) fn++ }
    return `P ${(tp / Math.max(1, tp + fp)).toFixed(3)} R ${(tp / Math.max(1, tp + fn)).toFixed(3)} (fp ${fp}, fn ${fn})`
  }
  const fams = [...new Set(rows.map(r => r.fam))].sort()
  console.log('leave-one-family-out:')
  for (const f of fams) console.log(`  ${f.padEnd(8)} ${evalOn(trainOn(rows.filter(r => r.fam !== f)), rows.filter(r => r.fam === f))}`)
  const m = trainOn(rows)
  console.log('all-data fit, per family:')
  for (const f of fams) console.log(`  ${f.padEnd(8)} ${evalOn(m, rows.filter(r => r.fam === f))}`)
  if (!filter) {
    const r = (xs: number[]) => `[${xs.map(v => +v.toFixed(4)).join(', ')}]`
    fs.writeFileSync(path.resolve(here, '../../src/lib/transcription/boundaryModel.ts'),
      `// Generated by scripts/transcription-eval/run.ts --fit — do not edit by hand.\n` +
      `// Features: ${FEATURES.join(', ')}.\n// Trained on ${rows.length} candidates (${pos} articulations) from ${new Set(rows.map(r => r.take)).size} eval takes.\n` +
      `import type { BoundaryModel } from './boundary'\n\n` +
      `export const BOUNDARY_MODEL: BoundaryModel = {\n  mean: ${r(m.mean)},\n  scale: ${r(m.scale)},\n` +
      `  w1: [\n${m.w1.map(row => `    ${r(row)},`).join('\n')}\n  ],\n  b1: ${r(m.b1)},\n  w2: ${r(m.w2)},\n  b2: ${+m.b2.toFixed(4)},\n}\n`)
    console.log('wrote src/lib/transcription/boundaryModel.ts')
  }
}

/** Class-balanced, L2-regularised one-hidden-layer tanh network on standardised features (full-batch Adam). */
function mlp(X: number[][], y: number[], H = 8, lambda = 1e-3, iters = 2500, lr = 0.02): BoundaryModel {
  const D = X[0].length, n = X.length
  const mean = Array.from({ length: D }, (_, j) => X.reduce((s, x) => s + x[j], 0) / n)
  const scale = Array.from({ length: D }, (_, j) => Math.sqrt(X.reduce((s, x) => s + (x[j] - mean[j]) ** 2, 0) / n) || 1)
  // clip standardised inputs: a few huge flux values must not dominate
  const Z = X.map(x => x.map((v, j) => Math.max(-6, Math.min(6, (v - mean[j]) / scale[j]))))
  const npos = y.reduce((s, v) => s + v, 0)
  const wPos = n / (2 * Math.max(1, npos)), wNeg = n / (2 * Math.max(1, n - npos))
  let seed = 12345
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5 }
  // parameters flattened: w1 (H×D), b1 (H), w2 (H), b2
  const P = H * D + H + H + 1
  const th = new Float64Array(P)
  for (let i = 0; i < H * D; i++) th[i] = rnd() * 2 / Math.sqrt(D)
  for (let h = 0; h < H; h++) th[H * D + H + h] = rnd() * 2 / Math.sqrt(H)
  const m1 = new Float64Array(P), m2 = new Float64Array(P)
  const hid = new Float64Array(H)
  for (let it = 1; it <= iters; it++) {
    const g = new Float64Array(P)
    for (let i = 0; i < n; i++) {
      const z = Z[i]
      let out = th[P - 1]
      for (let h = 0; h < H; h++) {
        let a = th[H * D + h]
        for (let j = 0; j < D; j++) a += th[h * D + j] * z[j]
        hid[h] = Math.tanh(a)
        out += th[H * D + H + h] * hid[h]
      }
      const e = (1 / (1 + Math.exp(-out)) - y[i]) * (y[i] ? wPos : wNeg)
      g[P - 1] += e
      for (let h = 0; h < H; h++) {
        g[H * D + H + h] += e * hid[h]
        const eh = e * th[H * D + H + h] * (1 - hid[h] * hid[h])
        g[H * D + h] += eh
        for (let j = 0; j < D; j++) g[h * D + j] += eh * z[j]
      }
    }
    for (let k = 0; k < P; k++) {
      const gk = g[k] / n + (k < H * D || (k >= H * D + H && k < P - 1) ? lambda * th[k] : 0)
      m1[k] = 0.9 * m1[k] + 0.1 * gk
      m2[k] = 0.999 * m2[k] + 0.001 * gk * gk
      th[k] -= lr * (m1[k] / (1 - 0.9 ** it)) / (Math.sqrt(m2[k] / (1 - 0.999 ** it)) + 1e-8)
    }
  }
  return {
    mean, scale,
    w1: Array.from({ length: H }, (_, h) => Array.from(th.subarray(h * D, h * D + D))),
    b1: Array.from(th.subarray(H * D, H * D + H)),
    w2: Array.from(th.subarray(H * D + H, H * D + 2 * H)),
    b2: th[P - 1],
  }
}

async function main() {
  if (args.includes('--fit')) return fit()
  const wavIdx = args.indexOf('--wav')
  if (wavIdx >= 0) return runWav(args[wavIdx + 1])
  console.log(`${'take'.padEnd(24)} ${pad('notes', 7)} ${pad('pitch err', 9)} ${pad('onsets', 7)} ${pad('lengths', 7)} ${pad('lead', 6)}  ${BOUNDARY_HEAD}`)
  const totals = { pitchErr: 0, notesOff: 0, onsetMiss: 0, lenMiss: 0, takes: 0 }
  const byFamily = new Map<string, BoundaryScore>()
  for (const take of [...TAKES, ...SF_TAKES]) {
    if (filter && !take.name.includes(filter)) continue
    const { pcm, beatZeroSec, truth } = 'sf' in take ? await renderSf(take as SfTake) : synth(take)
    const post = await posteriors(take, pcm)
    const det = detectWithSource(post, pcm, takeClicks(take, beatZeroSec, pcm), sourceFor(take.family))
    const raw = det.events
    if (args.includes('--stats')) console.log(`  ${take.name.padEnd(30)} ${(take.family ?? 'voice').padEnd(8)} → ${det.source.padEnd(8)} ${fmtStats(det)}`)
    const ts = take.timeSig ?? { beats: 4, beatType: 4 }
    const settings = { tempo: take.bpm, timeSig: ts, keySig: { fifths: take.keyFifths ?? 0, mode: 'major' as const }, grid: 1 as const }
    const t = transcribe(raw, beatZeroSec, settings)
    const b = scoreBoundaries(cleanTake(raw, settings).map(n => ({ midi: n.midi, start: n.startSec, end: n.endSec })), truth)
    const fam = take.family ?? 'voice'
    byFamily.set(fam, addScore(byFamily.get(fam) ?? emptyScore(), b))
    const got = t.events.map(e => ({ on: toUnits(e.onset), len: toUnits(e.length), midi: e.pitches[0].midi }))
    const wantMidi = take.notes.map(n => n.midi)
    const wantOn: number[] = []
    take.notes.reduce((p, n) => { wantOn.push(p); return p + n.units }, 0)
    const wantLen = take.notes.map((n, i) => (i === take.notes.length - 1 ? null : n.units - (n.rest ?? 0)))
    const beatUnits = 16 / ts.beatType
    const wantLead = (take.startUnits ?? 0) % beatUnits

    const pitchErr = edit(got.map(g => g.midi), wantMidi)
    const same = got.length === wantMidi.length
    const onsetOk = same ? got.filter((g, i) => g.on - got[0].on === wantOn[i]).length : NaN
    const lenOk = same ? got.filter((g, i) => wantLen[i] === null || g.len === wantLen[i]).length : NaN
    const lead = got.length ? got[0].on : NaN
    totals.takes++
    totals.pitchErr += pitchErr
    totals.notesOff += Math.abs(got.length - wantMidi.length)
    totals.onsetMiss += same ? wantMidi.length - onsetOk : wantMidi.length
    totals.lenMiss += same ? wantMidi.length - lenOk : wantMidi.length

    const n = wantMidi.length
    console.log(`${take.name.padEnd(24)} ${pad(`${got.length}/${n}`, 7)} ${pad(pitchErr, 9)} ${pad(same ? `${onsetOk}/${n}` : '-', 7)} ${pad(same ? `${lenOk}/${n}` : '-', 7)} ${pad(`${lead}/${wantLead}`, 6)}  ${boundaryCols(b)}`)
    if (verbose) {
      console.log(`   want ${take.notes.map((nt, i) => `${wantOn[i]}:${wantLen[i] ?? '·'}@${nt.midi}`).join(' ')}`)
      console.log(`   got  ${got.map(g => `${g.on - (got[0]?.on ?? 0)}:${g.len}@${g.midi}`).join(' ')}`)
      console.log(`   true ${truth.map(n => `${n.midi}@${n.start.toFixed(2)}-${n.end.toFixed(2)}`).join(' ')}`)
      console.log(`   raw  ${raw.map(e => `${e.midiNote}${e.cents != null ? (e.cents >= 0 ? '+' : '') + Math.round(e.cents) : ''}@${e.startTime.toFixed(2)}-${e.endTime.toFixed(2)}${e.reattack ? 'R' : ''}`).join(' ')}`)
      console.log(`   tempo ${t.detectedTempo} (typed ${take.bpm}), scoreStart ${t.scoreStartSec.toFixed(3)} s`)
    }

    if (fixtureNames.includes(take.name)) {
      const energyDb = frameEnergyDb(pcm, post.frames.length)
      const file = path.resolve(here, '../../src/lib/transcription/__fixtures__', `${take.name}.post.gz`)
      fs.writeFileSync(file, gzipSync(encodeFixture({ ...post, energyDb, beatZeroSec, take: { name: take.name, bpm: take.bpm, notes: take.notes, startUnits: take.startUnits } })))
      console.error(`  fixture: ${path.relative(process.cwd(), file)} (${(fs.statSync(file).size / 1024).toFixed(0)} KB)`)
    }
  }
  console.log(`\nTOTAL over ${totals.takes} takes: pitch errors ${totals.pitchErr}, extra/missing notes ${totals.notesOff}, onsets wrong ${totals.onsetMiss}, lengths wrong ${totals.lenMiss}`)
  console.log(`\nboundaries (cleaned line, before quantizing; onset ±${ONSET_TOL * 1000} ms; edges = extra notes at attack/release/middle/silence)`)
  console.log(`${'family'.padEnd(10)} ${pad('notes', 9)} ${BOUNDARY_HEAD} ${pad('wrong pitch', 11)}`)
  let all = emptyScore()
  for (const [fam, b] of [...byFamily].sort()) {
    all = addScore(all, b)
    console.log(`${fam.padEnd(10)} ${pad(`${b.detected}/${b.truth}`, 9)} ${boundaryCols(b)} ${pad(b.wrongPitch, 11)}`)
  }
  console.log(`${'all'.padEnd(10)} ${pad(`${all.detected}/${all.truth}`, 9)} ${boundaryCols(all)} ${pad(all.wrongPitch, 11)}`)
}

main()
