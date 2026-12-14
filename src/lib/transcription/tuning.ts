import type { PitchEvent } from '../../types/audio'
import type { KeySig } from '../../types/score'

const scaleClasses = (k: KeySig) => {
  const tonic = (((7 * k.fifths) % 12) + 12) % 12      // the major tonic of the signature
  return new Set([0, 2, 4, 5, 7, 9, 11].map(d => (tonic + d) % 12))
}

const SNAP_LEAN = 25            // cents toward an in-key neighbour that tips an out-of-key note

/**
 * One borderline note: a B♭ sung a little sharp in F major reads B♮, turning a perfect fifth into a
 * tritone. Pitch alone is a coin flip there; the key is not. An out-of-key note whose pitch leans
 * ≥ SNAP_LEAN toward an in-key neighbour moves to it. Leaning is measured against how this singer
 * typically sits (median `relCents` of the take), so a whole-take offset doesn't count as leaning.
 * A chromatic note sung near its centre stays. In minor, the raised 6th
 * and 7th count as in key (leading tones).
 */
export function snapToKey(events: PitchEvent[], key: KeySig): PitchEvent[] {
  const measured = events.filter(e => typeof e.relCents === 'number')
  if (measured.length < 3) return events
  const dur = (e: PitchEvent) => e.endTime - e.startTime
  const byRel = [...measured].sort((a, b) => a.relCents! - b.relCents!)
  const total = measured.reduce((s, e) => s + dur(e), 0)
  let acc = 0
  const typical = byRel.find(e => (acc += dur(e)) >= total / 2)!.relCents!
  const inKey = scaleClasses(key)
  if (key.mode === 'minor') {
    const minorTonic = (((7 * key.fifths + 9) % 12) + 12) % 12
    inKey.add((minorTonic + 9) % 12); inKey.add((minorTonic + 11) % 12)
  }
  const pc = (m: number) => ((m % 12) + 12) % 12
  return events.map(e => {
    if (typeof e.relCents !== 'number' || inKey.has(pc(e.midiNote))) return e
    const lean = e.relCents - typical
    const step = lean >= SNAP_LEAN && inKey.has(pc(e.midiNote + 1)) ? 1 : lean <= -SNAP_LEAN && inKey.has(pc(e.midiNote - 1)) ? -1 : 0
    if (step === 0) return e
    return { ...e, midiNote: e.midiNote + step, relCents: e.relCents - 100 * step, ...(typeof e.cents === 'number' ? { cents: e.cents - 100 * step } : {}) }
  })
}
