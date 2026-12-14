/**
 * MusicXML 3.1 (partwise) export — the interchange format every notation app reads.
 *
 * Two invariants drive most of the awkwardness here:
 *
 * 1. **MusicXML is single-cursor.** Concurrent voices and staves are written one after another,
 *    each preceded by a `<backup>` that rewinds the cursor to the barline. See `measureToXML`.
 * 2. **`<note>` child order is fixed by the DTD** — chord, pitch/rest, duration, tie, voice, type,
 *    dot, accidental, time-modification, stem, staff, beam, notations. Getting this wrong makes
 *    strict parsers reject the file, so `noteToXML` builds the children in exactly that order.
 *
 * Pitch is stored internally at CONCERT pitch. Engraving convention (and what MuseScore expects) is
 * WRITTEN pitch plus a `<transpose>` telling the reader how to get back to sounding — so a Bb
 * trumpet exports written D4 with `<transpose><chromatic>-2</chromatic></transpose>`. The key
 * signature is transposed to match.
 */
import type {
  Score, Note, Rest, NoteEvent, Part, Pitch, Tuplet, VoiceNumber,
  Accidental, KeySig, TimeSig, Clef, Annotation, ArticulationType, Tie,
} from '../../types/score'
import { eventBeatsR } from '../beats'
import { effectiveKeySig, resolvePartAccidentals } from '../accidentals'
import { samePitch } from '../ties'
import { concertPitchToWritten, transposeKeySigForDisplay } from '../transposition/transpose'
import { INSTRUMENT_DB } from '../instruments'
import { instrumentGroups } from '../export/partGroups'

export const MUSICXML_MIME = 'application/vnd.recordare.musicxml+xml'
export const MUSICXML_EXT = 'musicxml'

// ---------------------------------------------------------------------------- primitives

/** Escape text destined for XML character data or an attribute value. */
function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function gcd(a: number, b: number): number { while (b) { [a, b] = [b, a % b] } return a || 1 }
function lcm(a: number, b: number): number { return (a * b) / gcd(a, b) }

const TYPE_NAMES: Record<NoteEvent['duration'], string> = {
  whole: 'whole', half: 'half', quarter: 'quarter', eighth: 'eighth', sixteenth: '16th',
}

const ALTER_OF: Record<Exclude<Accidental, null>, number> = {
  sharp: 1, flat: -1, natural: 0, double_sharp: 2, double_flat: -2,
}

const ACCIDENTAL_FOR_ALTER: Record<number, Exclude<Accidental, null>> = {
  1: 'sharp', [-1]: 'flat', 0: 'natural', 2: 'double_sharp', [-2]: 'double_flat',
}

/** MusicXML `<clef>` is a sign plus the staff line it sits on. */
const CLEF_XML: Record<Clef, { sign: string; line: number }> = {
  treble: { sign: 'G', line: 2 },
  bass: { sign: 'F', line: 4 },
  alto: { sign: 'C', line: 3 },
}

const STEP_INDEX: Record<Pitch['step'], number> = { C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6 }

// ---------------------------------------------------------------------------- divisions

/**
 * `<divisions>` per quarter note. A note's `<duration>` is its SOUNDED length in divisions and must
 * be a whole number for every event, so we take the lcm of every sounded-length denominator in the
 * group. `eventBeatsR` returns that length as an exact fraction including nested-tuplet scaling and
 * dots, which makes this correct for any combination (nested 3:2 → ninths, double-dotted → eighths)
 * rather than relying on a fixed base that some rhythm eventually overflows.
 */
function groupDivisions(parts: Part[]): number {
  let l = 1
  for (const part of parts)
    for (const m of part.measures)
      for (const ev of m.notes) l = lcm(l, eventBeatsR(ev, m.tuplets).den)
  return l
}

const durationIn = (event: NoteEvent, divisions: number, tuplets?: Tuplet[]): number => {
  const beats = eventBeatsR(event, tuplets)
  return Math.round((beats.num * divisions) / beats.den)
}

// ---------------------------------------------------------------------------- tuplets

/**
 * The innermost tuplet an event belongs to, plus whether it opens/closes that group and the
 * CUMULATIVE ratio against the written value. MusicXML's `<time-modification>` wants the cumulative
 * product of the whole parent chain, which also makes sounded durations round-trip exactly even if
 * the importer flattens the nesting into one tuplet.
 */
function tupletContext(
  event: NoteEvent,
  tuplets?: Tuplet[],
): { isFirst: boolean; isLast: boolean; actual: number; normal: number } | null {
  const containing = (tuplets ?? []).filter(t => t.memberIds.includes(event.id))
  if (containing.length === 0) return null
  const tuplet = containing.find(t => !containing.some(o => o.parentId === t.id)) ?? containing[0]

  let actual = tuplet.played
  let normal = tuplet.inSpaceOf
  let parentId = tuplet.parentId
  const seen = new Set<string>([tuplet.id])
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    const parent = (tuplets ?? []).find(t => t.id === parentId)
    if (!parent) break
    actual *= parent.played
    normal *= parent.inSpaceOf
    parentId = parent.parentId
  }

  return {
    isFirst: tuplet.memberIds[0] === event.id,
    isLast: tuplet.memberIds[tuplet.memberIds.length - 1] === event.id,
    actual,
    normal,
  }
}

// ---------------------------------------------------------------------------- ties & slurs

/** Per-notehead span roles, keyed `${noteId}|${pitchId}`. */
interface SpanRoles {
  tieStart: Set<string>
  tieStop: Set<string>
  slurStart: Map<string, number>   // → slur number
  slurStop: Map<string, number>
}

const headKey = (noteId: string, pitchId: string) => `${noteId}|${pitchId}`

/**
 * Split a part's `ties` into true ties and slurs.
 *
 * `Tie` is one storage type for both; a span whose two endpoints share a pitch is a tie, otherwise
 * it is a slur. That is exactly the test the renderer applies (`samePitch`), so display and export
 * can never disagree. Slurs are numbered 1..6 and the number is released at the stop, because
 * MusicXML matches a slur's start to its stop by that number.
 */
function spanRoles(part: Part): SpanRoles {
  const roles: SpanRoles = {
    tieStart: new Set(), tieStop: new Set(), slurStart: new Map(), slurStop: new Map(),
  }

  // Document order of every event, so overlapping slurs can be numbered correctly.
  const order = new Map<string, number>()
  const events = new Map<string, Note>()
  let index = 0
  for (const m of part.measures) {
    for (const ev of m.notes) {
      order.set(ev.id, index++)
      if (ev.type === 'note') events.set(ev.id, ev)
    }
  }

  const findPitch = (end: Tie['from']): Pitch | undefined =>
    events.get(end.note)?.pitches.find(p => p.id === end.pitch)

  interface Slur { from: string; to: string; start: number; stop: number }
  const slurs: Slur[] = []

  for (const span of part.ties ?? []) {
    const from = findPitch(span.from)
    const to = findPitch(span.to)
    if (!from || !to) continue   // endpoint deleted; nothing to draw
    const fromKey = headKey(span.from.note, span.from.pitch)
    const toKey = headKey(span.to.note, span.to.pitch)

    if (samePitch(from, to)) {
      roles.tieStart.add(fromKey)
      roles.tieStop.add(toKey)
    } else {
      slurs.push({
        from: fromKey,
        to: toKey,
        start: order.get(span.from.note) ?? 0,
        stop: order.get(span.to.note) ?? 0,
      })
    }
  }

  // MusicXML pairs a slur's start with its stop by `number`, so a number may only be reused once
  // the previous slur carrying it has closed. Walking the slurs in start order and freeing a number
  // at its stop keeps concurrent slurs (common in piano writing) distinct.
  slurs.sort((a, b) => a.start - b.start)
  const freeAt = new Map<number, number>()   // slur number → document index it becomes free
  for (const slur of slurs) {
    let number = 1
    while (number < 6 && (freeAt.get(number) ?? -1) > slur.start) number++
    freeAt.set(number, slur.stop)
    roles.slurStart.set(slur.from, number)
    roles.slurStop.set(slur.to, number)
  }

  return roles
}

// ---------------------------------------------------------------------------- articulations

/** `<articulations>` children, keyed by our articulation type. */
const ARTICULATION_XML: Partial<Record<ArticulationType, string>> = {
  staccato: '<staccato/>', tenuto: '<tenuto/>', accent: '<accent/>',
  marcato: '<strong-accent/>', spiccato: '<spiccato/>',
}

/** `<technical>` children. Left-hand pizz has no dedicated element, so it goes out as free text. */
const TECHNICAL_XML: Partial<Record<ArticulationType, string>> = {
  upBow: '<up-bow/>', downBow: '<down-bow/>', snapPizz: '<snap-pizzicato/>',
  open: '<open-string/>', lhPizz: '<other-technical>left-hand pizzicato</other-technical>',
}

function articulationsXML(event: NoteEvent): string {
  const marks = event.articulations ?? []
  if (marks.length === 0) return ''
  const arts = marks.map(a => ARTICULATION_XML[a.type]).filter(Boolean).join('')
  const techs = marks.map(a => TECHNICAL_XML[a.type]).filter(Boolean).join('')
  // A fermata is its own <notations> child, not an articulation.
  const fermata = marks.some(a => a.type === 'fermata') ? '<fermata/>' : ''
  return (arts ? `<articulations>${arts}</articulations>` : '')
    + (techs ? `<technical>${techs}</technical>` : '')
    + fermata
}

// ---------------------------------------------------------------------------- pitch

/**
 * One `<pitch>` in WRITTEN spelling.
 *
 * `resolved` gives the SOUNDING alteration of this notehead (key signature applied, accidentals
 * carried through the bar and across ties), which is what `<alter>` must report — a carried F# has
 * no glyph but is still sharp. We rebuild a concert pitch carrying that alteration, transpose it for
 * the instrument, and read the written step/octave/alter off the result.
 */
function pitchXML(pitch: Pitch, instrument: string, concertFifths: number, resolvedAlter: number | undefined): string {
  const alter = resolvedAlter ?? (pitch.accidental ? ALTER_OF[pitch.accidental] : 0)
  const sounding: Pitch = { ...pitch, accidental: ACCIDENTAL_FOR_ALTER[alter] ?? null }
  const written = concertPitchToWritten(sounding, instrument, concertFifths)
  const writtenAlter = written.accidental ? ALTER_OF[written.accidental] : 0
  return `<pitch><step>${written.step}</step>`
    + (writtenAlter !== 0 ? `<alter>${writtenAlter}</alter>` : '')
    + `<octave>${written.octave}</octave></pitch>`
}

/** The notated accidental GLYPH, in written spelling — emitted only where the user entered one. */
function accidentalXML(pitch: Pitch, instrument: string, concertFifths: number): string {
  if (!pitch.accidental) return ''
  const written = concertPitchToWritten(pitch, instrument, concertFifths)
  if (!written.accidental) return ''
  return `<accidental>${written.accidental.replace('_', '-')}</accidental>`
}

// ---------------------------------------------------------------------------- notes

interface NoteContext {
  divisions: number
  instrument: string
  /** Concert key in effect for this measure; picks the written spelling's enharmonic interval. */
  concertFifths: number
  tuplets?: Tuplet[]
  resolved: Map<string, number>
  roles: SpanRoles
  /** MusicXML voice number — offset per staff so voices stay unique within a multi-staff part. */
  voiceNumber: number
  /** 1-based staff, only emitted for multi-staff (grand staff) parts. */
  staff?: number
}

function noteToXML(event: NoteEvent, ctx: NoteContext): string {
  const dur = durationIn(event, ctx.divisions, ctx.tuplets)
  const tctx = tupletContext(event, ctx.tuplets)
  const timeMod = tctx
    ? `<time-modification><actual-notes>${tctx.actual}</actual-notes><normal-notes>${tctx.normal}</normal-notes></time-modification>`
    : ''
  const tupletNotation = tctx && (tctx.isFirst || tctx.isLast)
    ? (tctx.isFirst ? '<tuplet type="start" bracket="yes"/>' : '') + (tctx.isLast ? '<tuplet type="stop"/>' : '')
    : ''
  const staffTag = ctx.staff ? `<staff>${ctx.staff}</staff>` : ''
  const voiceTag = `<voice>${ctx.voiceNumber}</voice>`
  const typeTag = `<type>${TYPE_NAMES[event.duration]}</type>`
  const dotTags = '<dot/>'.repeat(event.dots)

  if (event.type === 'rest') {
    const rest = event as Rest
    const notations = tupletNotation + articulationsXML(rest)
    // DTD order: rest, duration, voice, type, dot, time-modification, staff, notations.
    return `<note><rest/><duration>${dur}</duration>${voiceTag}${typeTag}${dotTags}${timeMod}${staffTag}`
      + (notations ? `<notations>${notations}</notations>` : '')
      + `</note>`
  }

  const note = event as Note
  const articulations = articulationsXML(note)

  return note.pitches.map((pitch, idx) => {
    const key = headKey(note.id, pitch.id)
    const isPrimary = idx === 0

    // <tie> is the SOUND element and <tied> the notation; MusicXML wants both.
    const tieStop = ctx.roles.tieStop.has(key) ? '<tie type="stop"/>' : ''
    const tieStart = ctx.roles.tieStart.has(key) ? '<tie type="start"/>' : ''
    const tiedStop = ctx.roles.tieStop.has(key) ? '<tied type="stop"/>' : ''
    const tiedStart = ctx.roles.tieStart.has(key) ? '<tied type="start"/>' : ''
    const slurStop = ctx.roles.slurStop.has(key) ? `<slur type="stop" number="${ctx.roles.slurStop.get(key)}"/>` : ''
    const slurStart = ctx.roles.slurStart.has(key) ? `<slur type="start" number="${ctx.roles.slurStart.get(key)}"/>` : ''

    // Tuplet brackets and articulations belong to the event, so only the primary head carries them.
    const notations = tiedStop + tiedStart + slurStop + slurStart
      + (isPrimary ? tupletNotation + articulations : '')

    return `<note>${isPrimary ? '' : '<chord/>'}`
      + pitchXML(pitch, ctx.instrument, ctx.concertFifths, ctx.resolved.get(pitch.id))
      + `<duration>${dur}</duration>${tieStop}${tieStart}${voiceTag}${typeTag}${dotTags}`
      + accidentalXML(pitch, ctx.instrument, ctx.concertFifths)
      + timeMod + staffTag
      + (notations ? `<notations>${notations}</notations>` : '')
      + `</note>`
  }).join('')
}

// ---------------------------------------------------------------------------- directions

/**
 * Dynamic tokens that MusicXML has a dedicated `<dynamics>` child for. Our catalog ids are
 * `dyn.<token>` and every token we offer happens to be a valid MusicXML element name, so the map is
 * an identity check rather than a translation.
 */
const DYNAMIC_TOKENS = new Set([
  'ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff', 'ffff', 'fffff',
  'fp', 'sf', 'sfz', 'sfzp', 'sffz', 'fz', 'rf', 'rfz', 'n',
])

/** Ornament glyphs that map onto a `<notations><ornaments>` child. */
const ORNAMENT_XML: Record<string, string> = {
  'orn.trill': '<trill-mark/>',
  'orn.mordent': '<mordent/>',
  'orn.mordentInv': '<inverted-mordent/>',
  'orn.turn': '<turn/>',
  'orn.turnInv': '<inverted-turn/>',
}

function direction(body: string, placement: 'above' | 'below'): string {
  return `<direction placement="${placement}"><direction-type>${body}</direction-type></direction>`
}

/**
 * The `<direction>` elements for one measure, built from the part's free-floating annotations.
 *
 * Marks we cannot represent faithfully are skipped rather than approximated:
 *
 * - **Ottava brackets** are deliberately exported as text, NOT `<octave-shift>`. Our model stores
 *   sounding pitch and treats an 8va bracket as pure decoration, so a real octave-shift would make
 *   an importer transpose the notes a second time.
 * - **Repeat endings** need barline structure the model does not have.
 * - **Glissando / trill extensions** attach to two specific noteheads; they belong on `<notations>`,
 *   which is a follow-up.
 *
 * Hairpins open at the start of their measure and close at its end: a `LineAnnotation` stores both
 * endpoints as pixel offsets inside one measure, which carries no rhythmic position to map onto.
 */
function directionsXML(annotations: Annotation[], measureId: string): { before: string; after: string } {
  const before: string[] = []
  const after: string[] = []

  for (const ann of annotations) {
    if (ann.anchor.measureId !== measureId) continue

    if (ann.kind === 'glyph') {
      const token = ann.symbolId.startsWith('dyn.') ? ann.symbolId.slice(4) : null
      if (token && DYNAMIC_TOKENS.has(token)) {
        before.push(direction(`<dynamics><${token}/></dynamics>`, 'below'))
      } else if (ann.symbolId === 'sym.segno') {
        before.push(direction('<segno/>', 'above'))
      } else if (ann.symbolId === 'sym.coda') {
        before.push(direction('<coda/>', 'above'))
      } else if (ann.symbolId === 'sym.pedalPed') {
        before.push(direction('<pedal type="start"/>', 'below'))
      } else if (ann.symbolId === 'sym.pedalUp') {
        before.push(direction('<pedal type="stop"/>', 'below'))
      }
      // Ornaments are attached to their note in `noteToXML`'s notations, not here.
      continue
    }

    if (ann.kind === 'line') {
      if (ann.lineType === 'cresc' || ann.lineType === 'decresc') {
        const type = ann.lineType === 'cresc' ? 'crescendo' : 'diminuendo'
        before.push(direction(`<wedge type="${type}"/>`, 'below'))
        after.push(direction('<wedge type="stop"/>', 'below'))
      } else if (ann.lineType === 'ottava8va' || ann.lineType === 'ottava8vb') {
        // Text, not <octave-shift> — see the note above.
        const label = ann.lineType === 'ottava8va' ? '8va' : '8vb'
        before.push(direction(`<words>${label}</words>`, 'above'))
      } else if (ann.lineType === 'pedalBracket') {
        before.push(direction('<pedal type="start" line="yes"/>', 'below'))
        after.push(direction('<pedal type="stop" line="yes"/>', 'below'))
      }
      continue
    }

    if (ann.kind === 'text') {
      const style = ann.style.italic ? ' font-style="italic"' : ''
      const weight = ann.style.bold ? ' font-weight="bold"' : ''
      before.push(direction(`<words${style}${weight}>${esc(ann.text)}</words>`, 'above'))
    }
    // `measureNumber` marks are dropped: MusicXML numbers measures itself.
  }

  return { before: before.join(''), after: after.join('') }
}

/** Ornament marks that should ride on a specific note, keyed by that note's id. */
function ornamentsByEvent(annotations: Annotation[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const ann of annotations) {
    if (ann.kind !== 'glyph') continue
    const xml = ORNAMENT_XML[ann.symbolId]
    const eventId = ann.anchor.eventId
    if (!xml || !eventId) continue
    out.set(eventId, (out.get(eventId) ?? '') + xml)
  }
  return out
}

function metronomeXML(tempo: number): string {
  return `<direction placement="above"><direction-type>`
    + `<metronome><beat-unit>quarter</beat-unit><per-minute>${tempo}</per-minute></metronome>`
    + `</direction-type><sound tempo="${tempo}"/></direction>`
}

// ---------------------------------------------------------------------------- measures

/** One (staff, voice) stream of a measure — what the single MusicXML cursor writes in one pass. */
interface Stream {
  part: Part
  staff?: number
  voice: VoiceNumber
  voiceNumber: number
}

interface MeasureContext {
  group: Part[]
  divisions: number
  index: number                       // 0-based measure index
  keySig?: KeySig                     // emit only when it changes
  concertKeySig: KeySig               // concert key in effect for this measure
  timeSig?: TimeSig
  clefs: boolean                      // emit clefs (first measure of the part)
  transpose: string                   // <transpose> block, or ''
  tempo?: number                      // emit a metronome mark here
  resolved: Map<string, Map<string, number>>   // partId → pitchId → sounding alter
  roles: Map<string, SpanRoles>                // partId → span roles
}

function measureToXML(ctx: MeasureContext): string {
  const { group, divisions, index } = ctx
  const lead = group[0]
  const measure = lead.measures[index]
  if (!measure) return ''

  const multiStaff = group.length > 1
  const instrument = lead.instrument

  // ---- attributes (only where something actually changes)
  const attrParts: string[] = []
  if (index === 0) attrParts.push(`<divisions>${divisions}</divisions>`)
  if (ctx.keySig) {
    const written = transposeKeySigForDisplay(ctx.keySig, instrument)
    attrParts.push(`<key><fifths>${written.fifths}</fifths><mode>${written.mode}</mode></key>`)
  }
  if (ctx.timeSig) {
    attrParts.push(`<time><beats>${ctx.timeSig.beats}</beats><beat-type>${ctx.timeSig.beatType}</beat-type></time>`)
  }
  if (ctx.clefs) {
    if (multiStaff) attrParts.push(`<staves>${group.length}</staves>`)
    group.forEach((part, i) => {
      const clef = CLEF_XML[part.clef]
      const number = multiStaff ? ` number="${i + 1}"` : ''
      attrParts.push(`<clef${number}><sign>${clef.sign}</sign><line>${clef.line}</line></clef>`)
    })
    if (ctx.transpose) attrParts.push(ctx.transpose)
  }
  const attributes = attrParts.length ? `<attributes>${attrParts.join('')}</attributes>` : ''

  // ---- directions from annotations, plus any tempo mark
  const annotations = group.flatMap(p => p.annotations ?? [])
  const measureIds = group.map(p => p.measures[index]?.id).filter(Boolean) as string[]
  const collected = measureIds.map(id => directionsXML(annotations, id))
  const dirsBefore = collected.map(d => d.before).join('')
  const dirsAfter = collected.map(d => d.after).join('')
  const tempoMark = ctx.tempo !== undefined ? metronomeXML(ctx.tempo) : ''

  // ---- the note streams: every (staff, voice) that has content, in staff-then-voice order.
  // Voices are offset by staff (staff 1 → 1,2; staff 2 → 5,6) so they stay unique within the part,
  // matching the convention MuseScore writes and expects.
  const streams: Stream[] = []
  group.forEach((part, staffIdx) => {
    const partMeasure = part.measures[index]
    if (!partMeasure) return
    for (const voice of [1, 2] as VoiceNumber[]) {
      if (!partMeasure.notes.some(n => n.voice === voice)) continue
      streams.push({
        part,
        staff: multiStaff ? staffIdx + 1 : undefined,
        voice,
        voiceNumber: staffIdx * 4 + voice,
      })
    }
  })

  const ornaments = ornamentsByEvent(annotations)

  let body = ''
  let previousDuration = 0
  for (const stream of streams) {
    const partMeasure = stream.part.measures[index]!
    const events = partMeasure.notes.filter(n => n.voice === stream.voice)

    // Rewind the cursor to the barline before every stream after the first.
    if (previousDuration > 0) body += `<backup><duration>${previousDuration}</duration></backup>`

    for (const event of events) {
      let xml = noteToXML(event, {
        divisions,
        instrument: stream.part.instrument,
        concertFifths: ctx.concertKeySig.fifths,
        tuplets: partMeasure.tuplets,
        resolved: ctx.resolved.get(stream.part.id) ?? new Map(),
        roles: ctx.roles.get(stream.part.id)!,
        voiceNumber: stream.voiceNumber,
        staff: stream.staff,
      })
      // Splice any note-attached ornament into this note's <notations>.
      const ornament = ornaments.get(event.id)
      if (ornament) {
        const wrapped = `<ornaments>${ornament}</ornaments>`
        xml = xml.includes('<notations>')
          ? xml.replace('<notations>', `<notations>${wrapped}`)
          : xml.replace('</note>', `<notations>${wrapped}</notations></note>`)
      }
      body += xml
    }

    previousDuration = events.reduce((sum, e) => sum + durationIn(e, divisions, partMeasure.tuplets), 0)
  }

  return `<measure number="${measure.number}">${attributes}${tempoMark}${dirsBefore}${body}${dirsAfter}</measure>`
}

// ---------------------------------------------------------------------------- parts

/**
 * `<transpose>` for a transposing instrument: how to get from WRITTEN back to SOUNDING.
 *
 * `INSTRUMENT_DB.transposition` is the opposite direction (semitones written ABOVE concert), so
 * both numbers are negated. The diatonic step count is derived by actually transposing a C4 rather
 * than from a table, so it stays correct for any interval the instrument DB grows.
 */
function transposeXML(instrumentKey: string): string {
  const semitones = INSTRUMENT_DB[instrumentKey]?.transposition ?? 0
  if (semitones === 0) return ''
  const middleC: Pitch = { id: 'probe', step: 'C', octave: 4, accidental: null }
  const written = concertPitchToWritten(middleC, instrumentKey, 0)
  const diatonic = (STEP_INDEX[written.step] + 7 * written.octave) - (STEP_INDEX.C + 7 * 4)
  return `<transpose><diatonic>${-diatonic}</diatonic><chromatic>${-semitones}</chromatic></transpose>`
}

function partToXML(group: Part[], score: Score, partId: string): string {
  const lead = group[0]
  const divisions = groupDivisions(group)
  const measureCount = Math.max(...group.map(p => p.measures.length))

  // Sounding alteration per notehead, shared with playback and the renderer so <alter> reflects
  // carried and tied accidentals rather than only the notated glyphs.
  const resolved = new Map(group.map(p =>
    [p.id, resolvePartAccidentals(p.measures, p.ties, score.globalKeySig)] as const))
  const roles = new Map(group.map(p => [p.id, spanRoles(p)] as const))

  const tempoAt = new Map<number, number>()
  for (const change of score.tempoChanges) tempoAt.set(change.measureNumber, change.tempo)

  const transpose = transposeXML(lead.instrument)

  const measures: string[] = []
  for (let i = 0; i < measureCount; i++) {
    const measure = lead.measures[i]
    if (!measure) continue
    measures.push(measureToXML({
      group,
      divisions,
      index: i,
      // Signatures are written only where they change; measure 1 always states them.
      keySig: i === 0 ? score.globalKeySig : measure.keySig,
      concertKeySig: effectiveKeySig(lead.measures, i, score.globalKeySig),
      timeSig: i === 0 ? score.globalTimeSig : measure.timeSig,
      clefs: i === 0,
      transpose,
      tempo: i === 0 ? score.tempo : tempoAt.get(measure.number),
      resolved,
      roles,
    }))
  }

  return `<part id="${esc(partId)}">${measures.join('')}</part>`
}

// ---------------------------------------------------------------------------- entry point

export function scoreToMusicXML(score: Score): string {
  const groups = instrumentGroups(score)

  // One <score-part> per instrument. A grand staff contributes ONE entry covering both its staves,
  // so the id is the leading part's — the partner's id never appears in the file.
  const partIds = groups.map(g => g[0].id)

  const partList = groups.map((group, i) => {
    const lead = group[0]
    const config = INSTRUMENT_DB[lead.instrument]
    const name = group.length > 1 ? (config?.displayName ?? lead.name) : lead.name
    const id = partIds[i]
    const instrumentId = `${id}-I1`
    return `<score-part id="${esc(id)}">`
      + `<part-name>${esc(name)}</part-name>`
      + `<score-instrument id="${esc(instrumentId)}"><instrument-name>${esc(config?.displayName ?? name)}</instrument-name></score-instrument>`
      + `<midi-instrument id="${esc(instrumentId)}">`
      + `<midi-channel>${(i % 15) >= 9 ? (i % 15) + 2 : (i % 15) + 1}</midi-channel>`
      // MusicXML numbers GM programs from 1; the DB stores the 0-based MIDI value.
      + `<midi-program>${(config?.midiProgram ?? 0) + 1}</midi-program>`
      + `</midi-instrument>`
      + `</score-part>`
  }).join('')

  const parts = groups.map((group, i) => partToXML(group, score, partIds[i])).join('')

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
<work><work-title>${esc(score.title)}</work-title></work>
<identification><encoding><software>Aria</software><encoding-date>${new Date().toISOString().slice(0, 10)}</encoding-date></encoding></identification>
<part-list>${partList}</part-list>
${parts}
</score-partwise>`
}
