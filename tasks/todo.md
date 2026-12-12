# Adjust-while-placing for symbols (2026-12-11)

Goal: size symbols while you place them instead of placing then fixing. A plain click keeps today's
default; press + drag sizes the mark, with a live grey preview. Decisions (user): hairpin box height
sets the mouth opening; repeats snap to barline + staff; endings snap to whole bars.

| Mark | Gesture while placing |
|---|---|
| Crescendo / decrescendo | **Box**: drag corner to corner. Width = length, height = mouth opening, box's vertical middle = line. |
| Trill ext., 8va, 8vb, pedal bracket | **Horizontal drag**: press = start, release = end; height locked to the press point. |
| 1st / 2nd ending | **Bar drag**: snaps from the start barline of the press bar to the end barline of the release bar. Click = that one bar. |
| Glissando | **Free drag**: press = start note, release = end note (any angle). |
| Arpeggio | **Vertical drag**: press at the top note, release at the bottom; height fits the span. |
| Repeat begin / end | **Click only**: bar height by default, snaps to the nearest barline + centred on the staff. Dragging later re-snaps to the nearest barline. |
| Everything else | Click (as now). |

## Steps
- [x] `annotationSpawn.ts`: `spawnGesture(entry)` + pure `annotationFromDrag` (beat-anchored), `snapBarGlyph`.
- [x] Types + reducer: `LineAnnotation.opening?`; `SET_HAIRPIN_OPENING` action.
- [x] `lineShapes.ts`: hairpins use `opening` when set (default 16px unchanged); `hairpinOpening` helper.
- [x] `AnnotationsLayer`: faded `draft` prop; square lip handle on a hairpin's open end (sharpshooter).
- [x] `useAnnotationPlacingDrag` hook shared by StaffCanvas + GrandStaffCanvas (window-level, Escape cancels).
- [x] Repeats: `lib/annotations/barGlyph.ts` — staff-height default (`BAR_GLYPH_SCALE`), x/y snapped at
      render time from `MarkSurface` (new `rightX`/`noteStartX`), ink-measured in Chrome. Click and
      drag-release go to the nearest barline.
- [x] Layout: `StaffSpec.repeatBeginIds`; a signature bar with a begin repeat gets `BEGIN_REPEAT_ROOM`
      after its signatures (notes move right, note area kept). Plain bars untouched.
- [x] Print: repeats at staff height (skip PRINT_GLYPH_SCALE); hairpin `opening` via shared buildLineShape.
- [x] Tests: `placingDrag.test.ts` (15), `engrave/barGlyph.print.test.ts` (4). 329/329, `npm run build` OK.
- [x] Browser (Chrome, headless): every gesture + preview, click defaults, repeats flush on barlines at
      staff height (incl. clef bar), lip handle, repeat drag re-snap, page view.

## Review
- Hook attaches its window listeners synchronously in `begin`: the first version used an effect and a
  fast press-drag-release could finish before it registered (seen in testing: a lost crescendo).
- Plain bars have a non-zero note-start offset (VexFlow stave padding) — room is applied only above a
  bare stave's offset; the first version widened plain bars and pushed the repeat off the barline.
- Not driven in the browser: grand staff (same code path as the single staff, via the shared hook).
- Repeats placed before this change keep their old size; MusicXML hairpin `spread` still not exported.

---

# Page view: features that cross onto the next line (2026-12-11)

Root cause: page view draws one canvas per system, each seeing only its slice of measures, and
the keyboard cursor is local state in one canvas. Anything that steps past the slice stops.

- [x] `cursorRelay.ts`: handoff type, `landInMeasure` (shared landing rules), `isRealPointerMove`
- [x] ScoreEditor: one pending handoff, passed to page-mode canvases as `cursorRelay`
- [x] Both canvases: crossings (→ / ← / auto-advance on full bar) go through `moveCursorToMeasure`,
      which hands off to the next/previous system when the bar isn't drawn here
- [x] Both canvases: cursor remembers its bar by id; when re-pagination moves that bar to another
      system (bars widen as you type), hand it off instead of stranding it
- [x] Adopting canvas claims the keyboard and scrolls its system into view
- [x] Mouse ownership: mousemove re-claims the keyboard; ignore mousemoves with no pointer motion
      (scroll-induced) so the scroll doesn't cancel the handoff
- [x] Paste: plan against the whole part, not the system slice (was "Not enough space")
- [x] AI cursor: only the canvas that held the cursor reports null (others were overwriting it)
- [x] Verify: unit tests for landInMeasure; build; lint no new errors; drive in browser

## Review (2026-12-11)
- Verified in headless Chrome, page view: auto-advance fills line 1 and continues on line 2; → / ←
  cross the line break both ways; filling the last bar with 16ths re-flowed it onto a new line and
  the cursor followed (overflow went into the next bar, no "Doesn't fit" toasts); short viewport
  scrolls the next line into view; paste split 2 beats + 2 beats across the break (was rejected).
- Scroll mode re-checked: auto-advance across 6 bars + auto-scroll, ← across barlines, chord-add.
- 310/310 tests (8 new in cursorRelay.test.ts). Lint: no new errors except one set-state-in-effect
  in each adoption effect (same pattern as the existing reflow effect). `tsc -b` errors remaining are
  in AnnotationsLayer.tsx — another session's in-progress annotation work, not this change.
- Not diffed against HEAD in-browser (another session was editing the same files, so no stash).

- [x] Follow-up: tie/slur drag across the line break (`tieSpan.tsx`). Leaving the source system
      mid-drag posts the drag's start to ScoreEditor instead of abandoning it; the same part's canvas
      under the pointer locks onto its nearest head and commits against the whole part on release;
      back on the source system it resumes as an ordinary drag; release elsewhere cancels. Preview is
      the two engraved halves. Grand staff: stays on the source's stave.
      Verified in Chrome: forward tie line 1 → line 2 (one engraved half per line), backward slur
      line 2 → line 1, drag out and back (normal in-line slur), release in the page gap (nothing
      added, no stray preview). 325/325 tests; lint counts unchanged.

## Review (implemented 2026-12-11)
Built per the approved plan. All of steps 1–6 done; 391 tests green; `tsc -b` + `pnpm build` clean; new files lint-clean.
- Pure core in `src/lib/transcription/`: rhythm (beat-hierarchy note splitter), spell (key-aware + bar accidental
  memory), notate/readBeatEvents (BeatEvents ⇄ bars, round-trip tested), clean, quantize, ripple, pipeline.
- Capture: `useTranscriptionCapture` (AudioWorklet PCM on Tone's clock, click via `lib/audio/metronome.ts`, 60 s cap,
  upload), worker bundled model + monophonic decode + cents. Preview audio `lib/audio/preview.ts` (no Transport).
- UI: Transcribe pill docked left of Ask Aria; `TranscriptionDialog` (setup → record → review on a real StaffCanvas
  with local undo) → placement mode (Insert-mode gaps, "Insert here") → `dispatchBatch` (one undo). Esc / × returns to
  the popup with the notes; other tools suspend placement.
- E2E (Playwright, dev + prod build): synthesized flat/jittered/vibrato scale upload → 8 clean quarters; fake-mic
  record with count-in; Esc restore; shortcut guard; ripple between existing notes; ⌘Z restores.
Found & fixed along the way: basic-pitch must be pre-bundled (was optimizeDeps-excluded → "module is not defined");
tfjs 3.21 `!window` crash in workers (`workers/tfjsWorkerShim.ts`); StaffCanvas `tempoChanges = []` default caused an
infinite layout loop for callers that omit it (now a stable constant).
Deviations: placement ghost is an "Insert here" label rather than a length bracket; spec examples were internally
inconsistent, so rhythm rules are documented in rhythm.ts (incl. "8 q 8" syncopation exception).
Not verifiable headlessly: real-voice accuracy and click/latency alignment — needs a human singing test.

# PDF export — MuseScore-style engraving (plan: ~/.claude/plans/i-want-to-work-indexed-tower.md)

Editor must not change. Print gets its own engraver + sizing profile.

- [x] renderer: optional `spacing` profile on buildSystemLayout/paginate (editor default unchanged)
- [x] renderer: extract `drawStaffInto` from renderStaff (editor output byte-identical)
- [x] staffSpecs.ts: shared spec building (ScoreEditor + print)
- [x] instruments: `shortName`, print display names (B♭)
- [x] engrave/profile.ts — MuseScore default distances, scale
- [x] engrave/system.ts — one system → SVG (staves, connectors, names, measure nos, tempo, annotations)
- [x] engrave/pages.ts — pure vertical pagination (title block, page numbers)
- [x] PrintDocument + print hookup + print CSS (editor view untouched during print)
- [x] tests: layout/pages unit tests; existing suite unchanged
- [x] verify: editor screenshots before/after; PDF vs MuseScore reference

## Review (2026-12-11)
- Editor unchanged: characterization snapshot (renderSnapshot.test.ts) built on the ORIGINAL renderer
  passes on the refactored one; 67/73 staff-card screenshots pixel-identical, the rest differ only
  in animated-background pixels at card corners.
- Print-only time-signature carry (`restateTimeSig: false`) — editor page mode still restates it.
- Export paper choice no longer mutates editor page-mode width (separate `printPaper` state).
- Verified in headless Chrome: Letter 612×792pt / A4 595×842pt PDFs, page counts match, no blank pages.
- Numbers in profile.ts are MuseScore defaults from memory, not checked against a .mscz; horizontal
  density tuned by eye (≈4 bars of quarters per system on Letter).
- Not done: MusicXML-in-MuseScore check; part extraction.
- Follow-up: glyphs were ~70% size (VexFlow sizes for 10px spaces, Aria uses 14px). Print now runs
  inside `withGlyphScale(1.4)` (renderer.ts) — noteheads fill a space, stems 3.5sp. Editor unchanged
  (test asserts editor SVG identical after a print, and MetricsDefaults/STEM_HEIGHT restored).

## PDF audit backlog (2026-12-11) — from rendering 5 stress scores in Chrome
All fixed 2026-12-11 (tests: src/lib/export/engrave/fixes.test.ts), except where noted.
- [x] P1 Ties/slurs across a system/page break → half-curves via VexFlow's one-ended StaveTie
      (`drawPartialTies`). Known gap: a slur spanning a whole middle system draws no middle piece.
- [x] P1 Line marks across breaks → per-system pieces (`lineSegment` in marks.ts, `segment` in
      buildLineShape). Auto gliss with an end on another system runs flat.
- [x] P1 Beamed notes sized as flagged → `beamAwareExtents` (print profile only).
- [x] P2 Text marks/labels → PRINT_TEXT_SCALE (editor 16px ↔ 11pt).
- [x] P2 Scaled marks pushed away from the staff by their growth.
- [x] P2 Courtesy key/time signatures at system end (`StaffSpec.courtesy`, layout reserves width).
- [x] P2 Hairpin opening capped at 16px — SHARED with the editor (approved; editor hairpins changed).
- [x] P3 Measure rests centred (print only).  - [x] "Violin II" → "Vln. II".
- [ ] P3 Auto marks collide across kinds — left as is: consistent with the editor (user OK).
- [x] P3 Glyph nudges scaled with print glyphs (`scaleGlyphNudges`).
- [x] P3 Boxed measure number suppresses the automatic one.
- [x] P3 `anchor.ref` recorded on place/move/stretch; print maps dx against it. Older marks fall back
      to the scroll layout.
- Open: a 7-staff system takes a page alone on Letter (vertical distances); revisit if wanted.

### Follow-up (2026-12-11): editor page view + exact mark placement
- [x] Editor page view draws half-ties/slurs and split line marks at system edges (same code as print).
- [x] Hand-placed marks are BEAT-anchored (`anchor.at`, `endAt`; src/lib/annotations/beatAnchor.ts).
      Measured over beat 4: scroll 0.00sp, page view was −0.96sp → 0.00sp, print was −0.58sp → 0.00sp.
- [x] Removed print's push-away offset and glyph-nudge scaling (both moved marks off the editor's spot).
- [x] Print keeps each glyph's ink centre where the editor's is (Bravura ink isn't em-centred).
- Legacy marks (no `at`) are assumed placed in continuous view; one placed in page view before this
  change may shift until it is dragged once.
Verified OK: chords/clusters, all accidentals + key cancellations, dots, rests, 2 voices,
articulations (all 11), alto clef, ledger lines, tuplets (3,5, nested, voice 2), cross-part
polyrhythm alignment, meter/key/tempo changes, grand staff brace, repeats/segno/coda glyphs,
pedal marks, grace/tremolo/arpeggio glyphs.

---

# AI changes — pitch display, meter capacity, marking placement engine

## 1. AI talks/reads pitch in the user's DISPLAYED space (concert vs transposed view)  [SMALL]

`transposedView` (ScoreEditor:120, default true) renders transposing parts as WRITTEN pitch; the AI
always talks concert → mismatch. Snapshot stays concert (ids/anchors depend on it); only change how the
AI TALKS + interprets user-named pitches for transposing parts.

- [ ] `useAiAgent.send(..., transposedView)`; ScoreEditor passes its `transposedView` through AiPromptBox.
- [ ] `scoreForAi` head gains `pitchDisplay: 'concert' | 'written'` (via ScoreViewOpts).
- [ ] `systemPrompt.ts`: static "Talking about pitch" rule — when `pitchDisplay:'written'`, for a part
      with non-zero transposition, name pitches to the user in WRITTEN terms and read user pitches for
      that part as written (`pitchSpace:'written'`). Non-transposing / concert view unchanged.

## 2. Never overfill a measure (asked 6/8 → got 12/8)  [SMALL]

`noteCanFit` already rejects overfill on ENTRY; the bug is order-dependent — note calls folded BEFORE
the `setTimeSig` in the same turn validate against the old meter.

- [ ] `useAiAgent`: within one turn, stage STRUCTURAL/global calls (setTimeSig/Key/add/insert/remove
      Measures) into `working` BEFORE note-entry calls (results keyed by id, so result order is free).
- [ ] `systemPrompt.ts`: meter guidance — set time sig before writing; capacity = beats×4/beatType
      quarter-beats (6/8 = 3 quarter-beats = six eighths; 12 eighths = 12/8).

## 3. Marking placement engine — routed AFTER the AI, per user spec  [LARGE]

Decisions locked with user: anchor marks to an **event id**; **AI-created marks only** (manual drag
still overrides, like ties); **include grace/tremolo/gliss now** (all already catalog glyph/line
entries — this is event-anchored placement, not new rhythm entities); **skip rehearsal** for now.

### Placement spec (routing table)
| symbolId(s) | H anchor | V zone | notes |
|---|---|---|---|
| `dyn.*` (p/f/mf/…) | measure start (after sigs) | below lowest note | default below; flip above if below occupied |
| `dyn.sf*`,`fz`,`sfz*`,`rf*` (sforzando fam.) | applicable beat x (event) | under lowest note of that beat | shift right at bar start (clear sigs) |
| `text.tempo` | measure start (after sigs) | above staff | stack above |
| `text.*` (plain/expr/heading) | measure start | above highest note | stack above |
| `orn.trill/mordent*/turn*` (+ orn.acc*) | centered over the note | above note | trillExt line stretches |
| `orn.grace/appoggiatura` | left of the note | on note | |
| `orn.tremolo1-3` | on the note stem | on stem | |
| `orn.gliss`,`orn.trillExt` (lines) | event head → end event head | between heads | 2-endpoint |
| `orn.arpeggio` | left of note | spans chord height | existing vertical stretch |
| `sym.repeatBegin/End` | left of measure, after sigs | vertical staff center | |
| `sym.segno/coda/pedal*/simile/…` | top-left of measure/effect area | above staff | scale to fit |
| `measureNumber` | measure start | above staff | existing box |
Collision flow: within a measure, auto marks group by side (above/below), sort by priority, stack
OUTWARD so none overlap ("dynamics default below, above if already below" is the general rule).

### Data model — types/score.ts
- [ ] `AnnotationAnchor`: add optional `eventId?`, `pitchId?` (target note/head), `auto?: boolean`
      (auto-placed, not yet user-overridden). Line annotations: add optional end `endEventId?/endPitchId?`
      for gliss/trillExt notehead→notehead.

### Placement engine — new `src/lib/annotations/placement.ts`
- [ ] `placementRuleFor(ann): { h: HAnchor; v: Zone; scaleToFit?; twoEnd? }` — the switch keyed by
      kind + symbolId category (table above). Pure, unit-testable.
- [ ] `layoutMeasureMarks(autoMarks, geom)` — resolves each mark's (x,y) from geometry and stacks
      within zones to avoid overlap (the "flow"). Handles the below→above flip.

### Geometry — renderer + StaffCanvas
- [ ] renderer: add `noteStartX` to `MeasureGeometry` (`stave.getNoteStartX()`); add stem extent to
      `NoteGeometry` (`stemTopY`,`stemBottomY`) for over-note / under-note / on-stem placement.
- [ ] StaffCanvas: pass a geometry accessor to AnnotationsLayer (measure x-range + noteStartX + staff
      top/bottom; per-event x + note top/bottom + stem; per-measure highest/lowest note; resolve
      eventId→geometry).

### Layer — AnnotationsLayer.tsx
- [ ] For `anchor.auto` marks, compute (x,y) via `layoutMeasureMarks` instead of `mx+dx / staveY+dy`.
- [ ] Drag end → dispatch MOVE_ANNOTATION with concrete dx/dy; reducer clears `auto` (manual override,
      "until adjusted by user, like ties").

### AI path — tools.ts / executor.ts / systemPrompt.ts
- [ ] `addMarking` tool: drop dx/dy; add optional `eventId`/`pitchId` (+ `toEventId`/`toPitchId` for
      gliss). Executor sets `anchor.auto=true` + event refs; NO zone stored (derived from symbolId).
- [ ] System prompt: AI targets a NOTE for note-anchored marks (dynamics beat, ornaments, tremolo,
      gliss); never sets position. Add a `placeOrnament`/reuse addMarking guidance.

### Reducer — scoreReducer.ts
- [ ] MOVE_ANNOTATION clears `anchor.auto`. ADD_ANNOTATION unchanged.

## Verify
- [ ] `pnpm test` green (add `placement.test.ts` for the routing switch + stacking); `pnpm build` clean.
- [ ] Manual: transposed Bb trumpet → AI names written pitch; "6/8 melody" → six eighths at 6/8;
      dynamics below / text above / sforzando under beat / trill over note / no overlaps.

## Review
All three parts landed. Typecheck + build clean; 36 tests pass (10 new in placement.test.ts).

- **Part 1** — `send(...,transposedView)` (ScoreEditor→useAiAgent), `pitchDisplay` in the snapshot head,
  new "Talking about pitch" prompt rule. Snapshot stays concert; only the AI's wording/interpretation
  switches to written for transposing parts when the view is transposed.
- **Part 2** — agent loop now stages STRUCTURE_FIRST calls (setTimeSig/Key/measures) before note entry
  each turn, so capacity validates at the intended meter; prompt gained explicit meter-capacity guidance.
- **Part 3** — everything stays in the annotation model. `AnnotationAnchor` gained `auto/eventId/pitchId`
  (+ line `endEventId/endPitchId`); new `placement.ts` routes each mark type to an H-anchor + V-zone and
  stacks overlapping marks outward (dynamics flip above when below is taken; gliss connects noteheads).
  Renderer exposes `noteStartX` + stem extents; StaffCanvas builds `PlacementGeom` and resolves auto marks;
  AnnotationsLayer renders auto marks from the engine and bakes concrete dx/dy on drag (reducer clears
  `auto` → manual override, like ties). `addMarking` tool dropped dx/dy, added event targeting.

### Follow-ups / accepted limitations
- Grand-staff (piano) auto-placement uses single-staff Y constants — fine for the treble path; revisit if
  AI marks target the bass staff.
- Gliss/tremolo/grace use existing catalog glyphs/lines (not real rhythmic grace notes) — matches "place
  the mark," per the include-all-now decision.
- Overlap test is a horizontal-span heuristic (fixed widths), not exact glyph metrics.
- Manual browser QA still pending (needs `vercel dev` + ANTHROPIC_API_KEY for the live AI path).

## Fix: AI cloning notes / overflowing measures (2026-07-02)
**Symptom:** "compose a 4-bar melody" placed notes twice, spilled past bar 4, second pass placed only one.
**Root cause:** the score snapshot was sent to the model only once (first user message) and never
refreshed; edit tool results returned only `{ok, placedId}`. Across a multi-turn edit (place notes, then
add tremolo/dynamics/articulations referencing those ids next turn) the model still saw the ORIGINAL
empty-measure snapshot, so it re-emitted the placements → notes cloned; on the second pass the bars were
already full in the working copy → most appends rejected, spilling into fresh measures.
**Fix:** each successful per-part edit now echoes the touched bar's updated content
(`projectMeasureById`) in its tool result, so the model sees its own edits + the ids to anchor later
marks. System prompt updated to trust the echo over the stale snapshot and never re-place. Typecheck clean.

## Fix #2: Accept clones the edit (2026-07-02)
**Symptom:** optimistic preview correct, but pressing Accept applied the notes twice.
**Root cause:** `approve` called `dispatchBatch(...)` INSIDE the `setTurns` updater. Updater fns must be
pure; React StrictMode double-invokes them, so the BATCH dispatched twice — the second pass re-appended
the same notes (same ids) → visible clone. Preview folds the actions once, so it looked fine.
**Fix:** read staged actions from a new `turnsRef`, dispatch once in the handler body (not double-invoked),
then mark the turn approved in a pure updater. Guarded against re-approve. Typecheck clean.

## Fix #3: AI composes transposing parts in the wrong key/pitch space (2026-07-03)
**Symptom:** Bb trumpet in concert A minor (written B minor, 2 sharps). Asked for a melody, the AI
writes F#/C# as CONCERT notes → the concert melody is drawn from the relative major (D major) and
"sounds major."
**Root cause:** supersedes Part 1's minimal approach. The snapshot still sends notes + keySig in
CONCERT while the user (default `transposedView=true`) sees WRITTEN, and never sends the part's written
key. The model must bridge concert↔written with semitone math it does unreliably, so it mixes spaces.
**Fix (Option A — make the AI snapshot match what the user sees):** serialize each transposing part in
WRITTEN pitch (notes + key) when transposed view is on, reusing the tested `transposeMeasuresForDisplay`
/ `transposeKeySigForDisplay` (they PRESERVE ids — the original "ids depend on concert" concern was
unfounded). Model reads/composes/names in one space; executor converts back to concert on write.

### Tasks
- [ ] serializeForAi.ts: `partDisplaySpace(part, transposedView)` + `displayMeasures(part, transposedView)`
      helpers. `scoreForAi` threads `transposedView`; per written part project displayMeasures, add
      `displayPitch:'written'` + part-level `keySig` (transposed globalKeySig base). Both full + scoped paths.
- [ ] projectMeasureById + projectMeasures: apply the SAME per-part transform (echo + getMeasures must
      match the focus window).
- [ ] executor.ts: thread `transposedView` into `executeToolCall` (→ projectMeasures for getMeasures).
      `toConcertPitch` effective space = `input.pitchSpace ?? partDisplaySpace` (explicit still wins).
      Route `removeChordNote`'s pitch through the same conversion (latent bug: raw written never matched).
- [ ] useAiAgent.ts: pass `transposedView` into scoreForAi, executeToolCall, projectMeasureById.
- [ ] systemPrompt.ts: rewrite Transposing/Talking-about-pitch — a `displayPitch:'written'` part's notes
      AND key are written; read/compose/name in that space; pitches default to the part's displayed
      space; analysis "ears" always report CONCERT/sounding. Key-inheritance rule gains part-level keySig
      fallback before globalKeySig.
- [ ] tools.ts: note concert/sounding in analysis + pitchSpace descriptions.
- [ ] Tests: written snapshot for a transposing part; executor round-trips placeNote (omitted pitchSpace)
      to concert under written view; removeChordNote matches a written pitch. `npm test` + `tsc` clean.

### Review (done)
All tasks landed. `tsc --noEmit` clean; 48 tests pass (8 new in `transposeForAi.test.ts`).
- serializeForAi: `partDisplaySpace` + `displayMeasures` + `displayKeyFields` helpers; all three
  projection paths (scoreForAi full + scoped, projectMeasureById echo, projectMeasures/getMeasures) now
  render transposing parts in written pitch + written part-level `keySig` under transposed view.
- executor: `executeToolCall(...transposedView)`; `toConcertPitch` defaults to the part's displayed
  space (explicit `pitchSpace` still wins); `removeChordNote` now routes through it (fixed latent bug);
  getMeasures forwards the flag.
- useAiAgent threads `transposedView` into the executor + echo.
- systemPrompt: unified "Transposing instruments & pitch space" section (compose in the part's shown key;
  don't re-interpret as concert — the exact minor→major mixup); key-inheritance rule gains part `keySig`;
  analysis "ears" flagged as concert/sounding. tools.ts pitchSpace + analysis descriptions updated;
  `pitchSpace` added to removeChordNote/placeTupletNote schemas.
- Not yet done: live browser QA of the AI path (needs `vercel dev` + ANTHROPIC_API_KEY).

## Rest-rule safeguard against AI edit/revert/retry

Problem: the AI could leave a bar with non-canonical rests if it made a change, reverted it, then
retried. Two independent causes — a dissolving tuplet permanently escaping normalization, and the
reducer silently dropping edits the command layer had already reported `ok:true`.

- [x] `settleMeasure` chokepoint in scoreReducer (prune BEFORE normalize; every mutating case ends
      here, incl. REMOVE_TUPLET and PLACE_TUPLET_NOTE which previously had no normalization at all).
- [x] `normalizeRestsByVoice` + `findRestViolations` + `measureRestsAreCanonical` in lib/rests, so
      the enforcer and the checker share one implementation of the exemption + the rules.
- [x] `NORMALIZE_MEASURE` action + `lib/ai/restGuard`: touched bars re-checked after every tool call
      and again before the batch becomes approvable; repairs ride inside the staged batch.
- [x] `no_effect` reporting in useAiAgent when immer shows the reducer changed nothing.
- [x] Pre-splice feasibility guard in PLACE_TUPLET_NOTE (an oversized note used to strand orphan
      placeholder rests in the bar).
- [x] Rest/tuplet ids made reproducible (`<measureId>:v<voice>:r<offset>`, `<noteId>:ph<k>`,
      `tup:<memberIds>`) — they were `crypto.randomUUID()`, so the three staged replays disagreed and
      a rest the model targeted silently no-opped on approve.

### Review (done)
106 tests pass (`src/lib/rests.test.ts` new, 25 cases against the spec's rest table; 5 new reducer
tests). `tsc --noEmit` clean, `vite build` clean, no new lint errors. Each regression test was
verified to FAIL against the pre-fix code before being kept.
- Not yet done: live browser QA of the AI path (needs `vercel dev` + ANTHROPIC_API_KEY).

---

# Scrubable playback cursor

The playhead was a playback-only visual (mounted only while sounding, position read straight off the
Tone transport, click-through overlay) and playback could only ever start at bar 1. It is now a
persistent, draggable transport position.

Locked with the user: snap to nearest onset; dragging while playing keeps playing from the drop
point; only the gutter lanes between tracks are click/drag targets (staff clicks stay note entry);
Play/Pause toggle + Back-to-start; reaching the end stops parked at the first note (no loop); a
selection behaves as the whole piece (its own domain, home, and end).

- [x] `timeline.ts`: `timeAtX` (inverse of `xAtTimeSmooth`) + `snapToOnset`, the one snap primitive.
- [x] `playback.ts`: `offsetSec` on `buildAndPlayScore`, `seekTo`, `getTransportSec`; the end
      callback is now scheduled at an ABSOLUTE time (was `+totalSec`, which a seek would misplace)
      and stops at the last selected note when a selection is playing.
- [x] `usePlayback`: owns the cursor. Playing → transport; otherwise → `cursorRef`; `getPositionSec`
      hides the difference. Adds seek + a scrub lifecycle (silence during drag, resume on drop).
      `PlaybackStatus` collapsed to `'playing' | 'paused'` — nothing is ever "stopped" now.
- [x] `usePlaybackScroll`: owns the seek domain (it owns the timeline). Snap points = the engraved
      timeline clipped to [first note, last note], or the selection's onsets. Also `timeAtContentX`,
      `contentXAtTime`, `revealCursor`.
- [x] `PlaybackComet`: mounts whenever there's sounding content; per-lane hit strip + orb grab area
      are the only pointer-enabled parts of the overlay; window-level drag; dimmed when parked.
- [x] `PlaybackBar`: Play/Pause toggle + Back-to-start (Stop removed).

### Review (done)
`tsc -b`, `vite build`, 106 tests, lint all clean (lint back to the pre-existing baseline of 19
errors in ScoreEditor; 0 in the new/changed playback files). Verified in a real browser: cursor
absent on an empty score and parked exactly on the first notehead once a note exists; click and drag
both snap to the nearest onset; drag while playing stays silent then resumes advancing from the drop
point; pause holds; end-of-score parks back at the first note; staff clicks still place notes without
moving the cursor; two tracks get a lane in the gutter with tracking lines through both staves.

Two bugs found and fixed during verification:
- Home was the leading EMPTY bar's placeholder point, not the first note — the domain now starts at
  the first sounding onset.
- Pausing inside the final note rewound the cursor to the start: the clamp used the last ONSET as
  the domain end, so anything past it read as out of range. The domain now ends where the music
  stops sounding.

---

# System layout — shared rhythmic columns + shared note-start across parts

Notes at the same beat do not line up vertically across parts. `computeSystemStaveWidths`
(renderer.ts:242) already equalises outer stave widths, so BARLINES align — but everything inside a
measure drifts. Two independent causes.

**Cause A — each staff's note area starts at a different x.** Every part builds its own `Stave` and
adds its own clef/key/time sig (renderer.ts:941, :1141), so `getNoteStartX()` differs per staff.
`StaffCanvas:340` transposes the key signature per instrument for display, so a Bb trumpet shows two
more sharps than the flute above it — ~20px — shifting that staff's whole note area right.

**Cause B — no shared rhythmic columns.** `formatDrawCollect` runs `new Formatter().joinVoices(...)
.format(...)` PER STAFF (renderer.ts:704). VexFlow assigns x from TickContexts built only from the
voices handed to that Formatter, so two staves get unrelated coordinates. Worse: the single-voice
branch uses VexFlow's duration-weighted native spacing while the multi-voice branch uses
`applyOnsetProportionalLayout` (renderer.ts:636) which is LINEAR in time — so two staves with
identical rhythms still disagree if one has two voices.

Every mature engraver solves this the same way: the layout unit is the SYSTEM, and the atomic
horizontal unit is a time-keyed COLUMN shared by all staves (MuseScore `Segment`s, LilyPond's
`Spacing_spanner` implementing Gourlay's spring-and-rod model, Finale's beat chart, Verovio
`Alignment`s). Aria's unit is currently the part.

**Key unlock:** `formatWidth = stave.getNoteEndX() - stave.getNoteStartX() - NOTE_PAD`
(renderer.ts:696). Stave widths are already system-shared, so once `noteStartX` is ALSO shared,
`formatWidth` is identical on every staff — one table of px offsets can then serve every staff.
Cause A must be fixed first; it is what makes Cause B tractable.

Decisions locked with user: ONE code path (every measure through the column engine — single-voice,
multi-voice, single-part, grand staff, scratch renders); duration-weighted `gap^0.6` spacing, not
linear; `buildPlaybackTimeline` rebuilt on the column table in the same change.

### Invariants — must not regress
- `MeasureGeometry.x`/`.width` unchanged → `getMeasureIndexAtX`, manual annotation anchoring
  (`x - g.x`) and measure hit-testing untouched.
- Pitch resolution is Y-only (`hitTest.ts`) — immune by construction.
- `xAtTimeSmooth`/`timeAtX`/`snapToOnset` keep exact current semantics; only POINT CONSTRUCTION
  changes. Their timeline.test.ts assertions must pass unmodified.
- Playback scheduling (`schedule.ts`, `audio/playback.ts`, `usePlayback.ts`) is pure time-domain and
  is not touched at all.
- `PlaybackComet` / `useScrollSync` need no changes — one `screenX` across synced scrollers stays
  correct, and becomes MORE correct.
- Ordering-based logic (`gapAtX` paste index, marquee select, tie endpoint pick) survives any x shift.

## 1. Exact rational onsets  [SMALL]

`buildMeasure` accumulates onsets as FLOATS (renderer.ts:611-616): `acc += eventBeats(...)`.
Three triplet quarters give 0, 0.333…, 0.666… with drift; `applyOnsetProportionalLayout` papers over
it by rounding to 1e-6. Cross-PART onset matching cannot rely on that. Exact machinery already exists
and is unused by the renderer: `eventBeatsR` (beats.ts:96) and `measureCapacityR` (beats.ts:116).

- [x] `rational.ts`: add `cmp(a,b)` (`a.num*b.den - b.num*a.den`) and `key(a)` (`${num}/${den}`).
      `r()` reduces and forces a positive denominator, so the key is canonical.
- [x] `BuiltMeasure.onsets: number[]` → `Rational[]`; `capacityBeats: number` → `capacity: Rational`.
      `EMPTY_BUILT` is a shared module-level singleton — never mutate.
- [x] `applyOnsetProportionalLayout` groups by `key(onset)` instead of `Math.round(o*1e6)/1e6`.

No visual change — existing rendering must look identical.

## 2. `src/lib/vexflow/columns.ts` — the column engine  [MEDIUM]

renderer.ts is untestable in Node (takes an `HTMLElement`); the spacing maths needs only VexFlow glyph
metrics. Headless VexFlow measurement is already proven — `accidentalAwareMinWidth` calls
`new Formatter().format(voices, vexMin)` with no rendering context (renderer.ts:168).

```ts
interface ColumnExtent { onset: Rational; accLeft: number; rightExt: number }
interface Column       { onset: Rational; dx: number }   // dx = px from the shared noteStartX
interface MeasureColumns { columns: Column[]; capacity: Rational; minWidth: number }
function buildColumns(perPartExtents: ColumnExtent[][], capacity: Rational, noteAreaWidth: number): MeasureColumns
```

1. UNION every part's every voice's extents into `Map<key(onset), ColumnExtent>`, merging by max of
   `accLeft` and of `rightExt`. Sort with `cmp`.
2. GAPS `gap_i = sub(onset_{i+1}, onset_i)`; last column's gap runs to `capacity`.
3. NATURAL WIDTHS `w_i = toFloat(gap_i) ** SPACING_EXPONENT`, `SPACING_EXPONENT = 0.6` (named,
   tunable). The Gourlay curve: a half note gets ~2x a 16th, not 8x.
4. RODS `rod_i = rightExt_i + ACC_GAP + accLeft_{i+1}`; final rod is `rightExt_last` as a trailing
   allowance. `leftPad = accLeft_0`.
5. `minWidth = leftPad + Σ rod_i` — replaces `accidentalAwareMinWidth` (renderer.ts:164), which walks
   `realNotes` in voice-1-then-voice-2 order and sums both voices SERIALLY (a real over-estimate when
   voices share onsets). The column form is correct AND automatically large enough for the cross-part
   union (part A whole note + part B sixteenths sizes the measure for B's rods).
6. SOLVE (spring-and-rod): allocate `d_i = usable * w_i / Σw` where `usable = noteAreaWidth - leftPad`;
   pin any `d_i < rod_i` as rod-bound; redistribute the remainder proportionally among free columns;
   iterate until stable (≤4 passes, monotonic). Emit cumulative `dx` starting at `leftPad`.

- [x] `columns.ts` + `columns.test.ts`: same onset ⇒ same dx regardless of contributing part; triplets
      vs straight eighths without an LCM; cross-part union sizes for the densest part; `gap^0.6`
      distribution; rod clamping under a tight width; monotonic non-decreasing dx.

## 3. Cause A — shared note-start  [MEDIUM]

Staves live in DIFFERENT SVGs (one StaffCanvas per part), so the max cannot be measured at draw time.
It goes in the existing system-layout pass, which already builds throwaway `StaveNote`s.

- [x] Extract the inline decoration block (renderer.ts:943-970) into `decorateStave(stave, {isFirst,
      clef, effKeySig, prevKeySig, effTimeSig, prevTimeSig})` returning `{keySigAdded, timeSigAdded}`.
      Draw pass keeps `decorGeometry` pushes + `markStavePreview` in the caller, driven by those flags.
- [x] `measureNoteStartOffset(...)`: throwaway `new Stave(0,0,W, STAVE_OPTIONS)`, `decorateStave(...)`,
      return `getNoteStartX()`. VERIFIED headless-safe: `getNoteStartX`/`setNoteStartX`/`getNoteEndX`
      each call `format()` if unformatted, and `Stave.format()` is pure glyph-metric arithmetic with
      no render context. The probe MUST use the same `spacingBetweenLinesPx: 14` as the draw pass —
      signature glyph widths scale with line spacing — so constant-ize it as `STAVE_OPTIONS` and use
      it at every `new Stave(...)` site.
- [x] LOAD-BEARING, found during planning: `ScoreEditor:748-754` passes `displayScore.globalKeySig`
      (CONCERT) and does not list `transposedView` (declared at :137) in its deps. Today that is
      nearly harmless because `decorForMeasure` charges a flat `FIRST_MEASURE_ALLOWANCE` regardless
      of accidental count. The moment the offset is MEASURED, the layout pass must see exactly the
      `displayKeySig` each staff actually renders (`transposeKeySigForDisplay(keySig, instrument)`,
      StaffCanvas:340). So `computeSystemLayout` cannot take `Part[]` + one global key — it takes a
      per-staff descriptor list carrying that staff's display keySig/timeSig/clef, and
      `transposedView` joins the memo deps. Preview parts must take `previewScore`'s sigs, live parts
      `score`'s — the current `displayScore` conflation is wrong for both.
- [x] VexFlow already does this internally: `Stave.formatBegModifiers(staves)` (stave.js:518) max-aligns
      `noteStartX` across a stave array. Unusable here (our staves live in separate SVGs built by
      separate React effects and never coexist), but it confirms the approach is idiomatic.
- [x] The exact identity that makes one shared table work, VERIFIED at note.js:339-344 and
      metrics.js:132: `getAbsoluteX() = tickContext.getX() + stave.getNoteStartX() + 12`, where 12 is
      the global `Stave.padding`. So once `noteStartX` and `staveWidth` are shared, absolute x is
      fully determined by `(measureX, noteStartOffset, column.dx)` — computable WITHOUT rendering,
      which is what lets the playback timeline drop its dependency on rendered geometry.
- [x] `noteStartOffsets[i] = max` across all parts.
- [x] Draw pass: after `decorateStave`, `stave.setNoteStartX(x + noteStartOffsets[idx])` (exists in
      VexFlow 5, stave.d.ts:42). Modifiers first, then setNoteStartX, then draw — signature glyphs stay
      put and only the note origin moves, which is the engraving convention.
- [x] Width safety: `staveWidth[i] = noteAreaWidth[i] + NOTE_PAD +
      max(decorAllowance[i], noteStartOffsets[i] + POST_DECOR_PAD)` — keeps the generous existing
      allowances while guaranteeing the note area never shrinks when a real 7-accidental signature
      exceeds the 130px guess.
- [x] `decorGeometry` x heuristics (`x + 65`, `x + KEY_CHANGE_ALLOWANCE/2`) left alone — out of scope.

Verify: concert part above a Bb transposing part in a sharp key → first notehead x identical on both.

## 4. Cause B — wire the column engine  [LARGE]

- [x] `computeSystemStaveWidths` → `computeSystemLayout(parts, globalTimeSig, globalKeySig):
      SystemLayout` returning `{staveWidths, noteStartOffsets, columns}`. It already builds throwaway
      measures per part (renderer.ts:213); now also harvests `ColumnExtent[]` via `noteExtents` (:149).
- [x] `applyOnsetProportionalLayout` → `applyColumnLayout(built, columns)`: look each note's column up
      by `key(onset)` and `getTickContext().setX(column.dx)`. Tick-context x is note-start-relative and
      note-start is now shared, so equal onsets land at equal ABSOLUTE x across every staff.
- [x] Delete the `multi` branch in `formatDrawCollect` (:698-705). Voices still format individually
      first (accidental columns, displaced heads, beams), then every note is pinned by column. Beams,
      tuplet brackets, glyph nudges, ties and geometry collection all read positions AFTER formatting.
- [x] Ghost notes (:340-358) no longer influence x. Keep them (voice tick validation / `setStrict(false)`)
      but confirm they never receive a pinned x and never draw.
- [x] Grand staff: fold `renderGrandStaff` onto the same engine so treble and bass share columns. Fix
      the missing collision floor at :1091/:1099 (blends without the `Math.max(..., ceil(min))` that
      renderStaff:901 and computeSystemStaveWidths:265 both apply).
- [x] Plumbing: ScoreEditor:748-755 memoizes over `previewScore ? [...score.parts, ...previewScore.parts]
      : score.parts` — PRESERVE that concatenation so staged AI previews share the same columns.
      `forcedStaveWidths` → `systemLayout` through `commonCanvasProps` → StaffCanvas/GrandStaffCanvas →
      `renderStaff`/`renderGrandStaff`.
- [x] Scratch callers (ghostNote:55, InsertStaff:106, StaffSmokeTest:22) pass no system layout — under
      the one-path rule they compute a local single-part table via the same `buildColumns`. No fallback.

## 5. Playback timeline on columns  [MEDIUM]

`buildPlaybackTimeline` (timeline.ts:101) reads `score.parts[0]` only (:102) and only that measure's
primary voice (:132), while `PlaybackComet` draws that one `screenX` through EVERY staff card
(:187, :307). The column table IS a time→x map, so it replaces both hacks.

- [x] `PlaybackLayout` gains `columns: MeasureColumns[]`, sourced from ScoreEditor's memoized
      `SystemLayout` (not the canvas callback — measure geometry still comes from the reporting canvas,
      and `reportsLayout: i === 0` stays valid because `MeasureGeometry` is identical across parts).
- [x] Per measure walk `columns` instead of `part.measures[mIdx].notes`:
      `time = measureStart + toFloat(col.onset) * (60/tempo)`, `x = measureGeom.noteStartX + col.dx`.
- [x] Empty measure keeps its single `fallbackX = noteStartX` point (:121, :144).
- [x] Deletes the `primaryVoice` selection and the `score.parts[0]` restriction — columns are already a
      merged, monotonic time axis across all parts and voices, exactly what `xAtTime` needs.
- [x] `col.dx` is the tick-context anchor = the notehead's LEFT edge, matching the deliberate choice to
      anchor on `n.x` not `n.cx` (:137-140) so the playhead rides the stem. Semantics preserved.
- [x] `usePlaybackScroll.ts` / `PlaybackComet.tsx` need no changes; rewrite the now-stale comment at
      usePlaybackScroll:45-48 ("x comes from part 0…") to describe the column source.
- [x] `timeline.test.ts` fixtures move to the new input shape; the `xAtTimeSmooth`/`timeAtX`/
      `snapToOnset` assertions stay untouched.

## 6. Tune and verify  [SMALL]

- [x] Sweep `SPACING_EXPONENT`, `BLEND_FACTOR` (0.35), `SPACING_FACTOR` (1.5) against real scores.
      These interact differently now: `minWidth` DROPS for multi-voice measures (serial over-estimate
      gone), so measures may come out narrower at the same constants.

### Risks
- Spacing changes EVERYWHERE — inherent; you cannot have cross-part alignment while each staff spaces
  natively. Single-part scores change too. `SPACING_EXPONENT` is the knob.
- Fixed-px proximity budgets (`CHORD_PROXIMITY_X=20`, `BRUSH_R=15`, `NOTEHEAD_HIT_R=12`,
  StaffCanvas:31,53,54) get relatively stingier as columns widen — more clicks fall through to
  `append`. Feel-check in step 6; only scale if it actually degrades.
- ~~Persisted absolute-px overrides don't rescale.~~ CHECKED AND WRONG: `cp1`/`cp2`
  (curvePlacement.ts:217-218) are curve HEIGHTS (`cp2 = cp1 + 4`), not x-coordinates, and
  `accidentalOffset` is a delta applied on top of VexFlow auto placement, so it travels with the
  note. No persisted-data migration is needed. A hand-arched tie over a respaced span reads slightly
  flatter or rounder; that is all.
- Headless `Stave.format()` is an assumption — verify first in step 3; fall back to measuring one
  hidden stave per measure in a scratch SVG if it needs a context.
- `InsertStaff:141-150` has its own `nearestNoteAtX` using raw `leftX` with no `ACCIDENTAL_ZONE_WEIGHT`
  — isolated single-measure render, but re-check after step 4.
- Auto annotation placement (placement.ts:143-153) anchors on `noteStartX`, so marks shift with the
  shared value. Cosmetic and more consistent; `placement.test.ts` uses a fabricated fixture.

### Verification
`npx vitest run` (new `columns.test.ts`, updated `timeline.test.ts`, existing suites green),
`npx tsc --noEmit`, production build, then end-to-end in a browser:
1. Cause A — concert part above a Bb transposing part in a sharp key: first noteheads share an x.
2. Cause B — part A whole note / part B four quarters / part C sixteenths: beats 1-4 line up on all
   three, measure wide enough for C.
3. Tuplets — straight eighths against triplets across two parts: beat boundaries align, triplets sit
   evenly between them, no LCM blowup.
4. Grand staff — treble and bass with different rhythms align.
5. Playback — comet tracks through all parts including at columns part 0 lacks; drag-to-scrub and
   click-to-seek still snap to onsets; auto-scroll keeps up.
6. Editing — chord/insert click zones, delete brush, marquee select, tie drag, accidental nudge.
7. AI preview — staged violet notes share columns with live notes (the `previewScore` concatenation).

### Review (done)

`tsc -b`, `vite build`, **139 tests** (up from 106; +33 new across `columns.test.ts` and
`systemLayout.test.ts`). Lint unchanged at the pre-existing baseline of 84 problems — zero new.

**Verified in a real browser** (Trumpet in Bb + Violin, and Trumpet + Piano grand staff), measuring
`g.vf-notehead` bounding boxes straight out of the DOM:

| case | result |
|---|---|
| Cause A — trumpet key sig 20.92px wide vs violin 0px | first noteheads at 118.48 / 118.56 |
| Cause B — trumpet 2 halves (beats 0,2) vs violin 4 quarters (beats 0-3) | beat 0 delta 0.08px, beat 2 delta 0.08px |
| Three staves, two cards — trumpet + piano RH quarters + piano LH halves | all three aligned on beats 0 and 2 |
| Tuplet — trumpet 3:2 triplet vs violin straight quarters | beat 0 delta **exactly 0.000**; triplet notes fall strictly between the straight beats |
| Playback | comet at the same x (277.8) on every staff card; no console errors |
| Density — 8 eighths in a bar | even 53.41px spacing at 11.8px glyph width; no collisions |

The residual 0.08px is the difference between a HOLLOW half notehead's inked bounding box and a
FILLED quarter notehead's — not a layout offset. Half-against-half measures 118.48 vs 118.48 and
217.2 vs 217.2, i.e. exactly zero.

### Things found during implementation

1. **`ScoreEditor` was passing the CONCERT key signature to the width pass and omitting
   `transposedView` from its deps.** Harmless while `decorForMeasure` charged a flat allowance;
   load-bearing the moment the offset is measured. Fixed by replacing `computeSystemStaveWidths
   (Part[], ...)` with `buildSystemLayout(StaffSpec[])`, where each spec carries the DISPLAY key
   signature, and by giving preview parts their own source score's globals instead of the conflated
   `displayScore`.
2. **`cp1`/`cp2` are curve HEIGHTS, not x-coordinates** (`cp2 = cp1 + 4`), and `accidentalOffset` is
   a delta on top of auto placement. The feared persisted-px migration does not exist. Risk dropped.
3. **`getAbsoluteX() = tickContext.getX() + stave.getNoteStartX() + 12`**, where 12 is the global
   `Stave.padding` metric (vexflow note.js:339-344, metrics.js:132). This is the identity that makes
   one shared table work, and it also means absolute x is computable WITHOUT rendering — which is
   what let `buildPlaybackTimeline` drop its dependency on rendered geometry entirely.
4. **VexFlow already ships `Stave.formatBegModifiers(staves)`**, which max-aligns `noteStartX` across
   a stave array. Unusable here (our staves live in separate SVGs from separate React effects and
   never coexist), but it confirms the approach is idiomatic; we replicate its final step.
5. **`noteExtents` reports `notePx: 2` under Node** because the music font never loads there. The
   real render path runs `buildSystemLayout` in the browser, where it is the true 11.8px, so
   production rods are correct — but unit tests must not assert absolute px from VexFlow metrics.
6. `buildPlaybackTimeline` now takes bar durations from the column table's own `capacity` rather than
   re-walking part 0's meter, so a bar can never be timed against one meter while engraved against
   another.

### Deliberately deferred
- `FIRST_MEASURE_ALLOWANCE` / `KEY_CHANGE_ALLOWANCE` are still generous upper bounds used alongside
  the measured offset (`max` of both). Replacing them outright with the measured value would change
  every width in the app — worth doing, separately.
- Ghost notes are kept: they no longer influence x, but still fill each Voice's tick total so the
  isolated per-voice format behaves. Removing them is a clean follow-up.
- Formatting voices in isolation still skips VexFlow's cross-voice accidental de-collision. That was
  already true for multi-voice measures; single-voice measures have no cross-voice accidentals, so
  moving them onto this path introduces no new collision class.

---

# Page view — wrapped, paginated score layout  ✅ DONE

A second layout mode beside the endless right-scrolling system: measures wrap, and each gray
rounded "page" holds one full stack of instruments. Toggle sits in the Auto-advance / Transposed-
parts bubble (`BookOpen` icon); scroll mode stays the default.

## What was built
- [x] `renderer.ts` — `sliceStaffSpec(spec, range)` narrows a part to one system by resolving the
      signatures IN FORCE at `range.start` and handing them over as the slice's globals. Equivalent
      to the backwards `effectiveKeySigAt` scan, so a key change three systems back still applies,
      and the slice's first bar automatically re-states clef + key + time.
- [x] `renderer.ts` — `buildSystemLayout(staves, { targetWidth })` justifies a system: note areas
      (the only elastic part) stretch or compress toward, never past, their collision floors.
      Rounding runs on the running total so the closing barline lands exactly on the page edge.
- [x] `pagination.ts` — `paginate(staves, pageWidth)`: estimate the break from unjustified widths,
      then VERIFY each candidate with a real build (a system head costs extra — it restates the
      signatures), then justify. Sparse final systems keep their natural width.
- [x] `ScoreEditor` — `pageView` state + `ResizeObserver` on the score pane (fluid width); pages
      render as `[data-score-page]` sheets, each mapping every group through `renderGroup`.
- [x] `StaffCanvas` / `GrandStaffCanvas` — `pageMode` prop: transparent card, no horizontal scroll,
      no `scrollSync`. They receive a self-contained slice, so their index math is untouched.
- [x] `TrackHeader` — `onPage` palette (dark text on the light sheet); measures control shows once.
- [x] Playback — `buildPagedPlaybackTimeline` tags each onset with its page and a page-local x;
      `xAtTimeSmooth` holds at end-of-line across a break instead of sweeping backwards;
      `timeAtPageX` scrubs within one page; the comet resolves its page, spans only that page's
      staves, and scrolls the next sheet into view when the music crosses.

## Verified
`npm run build` clean, 156/156 tests pass (17 new in `pagination.test.ts`). Driven headlessly:
pages tile the score, reflow on resize (1500px → 2 pages, 900px → 4) with no horizontal overflow,
edits on page 2 land on page 2, scrubbing seeks, and the comet crosses pages at the right moment.

## Known limits
- A tie/slur spanning a system break is not drawn (`drawTies` skips endpoints outside the slice).
- Review (AI diff) mode keeps the scrolling side-by-side layout — comparing clones matters more
  there than the page metaphor.

## Follow-up: solo-instrument cursor lane
With one instrument there is no gutter between staves for the playback cursor to ride, so it fell
back to floating *below* the staff — adrift in scroll mode, and landing on the next page's header
in page mode. The lane now sits on the instrument-name row above the staff: reserved chrome, so it
steals no note-entry clicks, and it stays inside the track's own block. `TrackHeader` gains
`data-track-header` (how the comet finds it, walking up past the canvas's wrapper div) and a
`roomy` variant that gives the row height for an 18px orb when it is the sole instrument. With two
or more instruments nothing changes — the orb goes back to the gutter.

## Follow-up: cross-page seeking + the page-break landing bug
- Lane hit strips now exist on EVERY page, not just the one the playhead is on: the lane geometry
  moved out of the render loop into `geometryOf(scope)` so inactive pages can be measured too.
  The orb, its wake and the tracking lines still draw only on the active page (`LaneBox.active`),
  so the cursor stays locked to its own page while remaining reachable from any other.
- Fixed: locking onto the FIRST note of any page but the first stranded the cursor on the previous
  page's far right. `xAtTimeSmooth`'s page-break hold (which stops the playhead sweeping backwards
  across a break) was still returning the OLD page's x at the exact moment the new page's first
  note sounds. Now `t >= b.time` hands over to the new page. Covered by regression tests in
  `timeline.test.ts` — verified to fail (500 vs 100) without the fix.

# Export — MusicXML, MIDI, native .aria, PDF ✅ DONE

Aria had no way to get a score out of the browser: no persistence, no download plumbing, and
closing the tab lost the work. This adds the four formats a notation editor is expected to have,
matching what MuseScore/Sibelius/Dorico offer. `docs/prd.html` already specified this trio
(MusicXML 3.1, MIDI via `@tonejs/midi`, PDF via print CSS), so this executes an existing decision.

## What shipped

- **Bravura is now bundled** (`public/fonts/Bravura.woff2` + `@font-face` in `index.css`). It was
  referenced as a CSS `font-family` in five places with no font file — dynamics, ornaments and
  hairpin labels silently fell back to serif on any machine without Bravura installed locally.
  This was a live rendering bug, not only a print one. VexFlow draws notation as SVG outlines, so
  only the annotation layer needed it.
- **`src/lib/export/`** — `download.ts` (the single blob/anchor path), `native.ts` (`.aria`
  envelope), `midi.ts`, `mxl.ts`, `pageSize.ts`, `print.ts`, `partGroups.ts`, `index.ts` (format
  registry + `exportScore`).
- **MusicXML serializer rewritten.** The existing `scoreToMusicXML` was good on divisions and
  tuplets but unused, untested, and would have imported wrongly: no `<clef>` (everything treble),
  no `<transpose>` (a Bb trumpet landed a tone off), tie *starts* without *stops*, no `<tied>`
  notation, no slurs, no dynamics/articulations/tempo, single `<dot/>` for double-dotted notes, a
  grand staff as two unrelated instruments, unescaped text, and `<accidental>` in the wrong DTD
  position. All fixed; `<note>` children now follow the DTD order exactly.
- **Grand staff merges to one instrument** in every format (`instrumentGroups`), so a piano is one
  `<score-part>` with `<staves>2</staves>` and one MIDI track — shared by MusicXML and MIDI.
- **MIDI** is a thin adapter over `buildSoundingSchedule`, so exports match playback exactly. GM
  programs added to `INSTRUMENT_DB` as `midiProgram`.
- **Page size** (`fit` / US Letter / A4). A pinned size overrides the `ResizeObserver` width, so
  page mode is now WYSIWYG and a print is reproducible at any window size.
- **PDF via print CSS** — `@media print` in `index.css`, `@page` injected at print time (it cannot
  be scoped by selector). `data-print-hide` on toolbar, sidebar, footer, AI panel, review bar,
  playhead, Measures button, the empty-track hint and the measure-completeness tint.
- **UI**: `FileMenu.tsx` (Open/Save/Export/Print, self-contained so the toolbar's props didn't grow)
  and `ExportDialog.tsx`. Shortcuts ⌘S / ⌘E / ⌘P in the existing keydown handler, via refs.
- **`LOAD_SCORE`** action — opening a `.aria` file goes through normal history, so it is undoable.

## Verification

216 tests pass (18 files; 37 new across serializer/midi/mxl/native). Driven end-to-end in Chromium:
placed notes → File menu → Save → exported MusicXML/MIDI/MXL through the real dialog → reloaded the
page → reopened the `.aria` file and confirmed the same 92 glyph paths came back. Print media check:
0 chrome elements visible, white sheets at 720px (Letter less margins), `break-inside: avoid`, PDF
generated, no console errors. Exported files validated outside the app: MusicXML parses as
`score-partwise` 3.1 with `chromatic -2` and written key of 2 sharps; MIDI is type-1 at 480ppq;
`.mxl` is a valid zip with `mimetype` stored first.

## Known limits / follow-ups

- **Not yet opened in MuseScore.** The unit tests assert structure and the XML parses, but the real
  acceptance test is a round-trip through MuseScore/Sibelius. Do this before calling it shipped.
- Ottava brackets export as `<words>8va</words>`, NOT `<octave-shift>`: the model stores sounding
  pitch and treats the bracket as decoration, so a real octave-shift would transpose twice on import.
- Repeat endings (`ending1`/`ending2`) are skipped — they need barline structure the model lacks.
- Glissando and trill extensions are skipped: they attach to two specific noteheads and belong on
  `<notations>`. Worth adding, since `LineAnnotation` already carries `endEventId`/`endPitchId`.
- Hairpins open at the start of their anchored measure and close at its end — a `LineAnnotation`
  stores pixel offsets, which carry no rhythmic position to map onto.
- `Duration` stops at `sixteenth`, so no 32nds/64ths can round-trip.
- The MusicXML *importer* (`parser.ts`) is still the old one and remains unused and lossy (drops
  ties and annotations). Only `.aria` round-trips losslessly.
- If `afterprint` never fires, page mode and the paper size stay as printing left them.
- Faint gray lines above/below each staff appear in the PDF. Pre-existing screen rendering (visible
  on screen too), not caused by the print stylesheet — worth a look separately.
- No audio (WAV/MP3) or PNG/SVG export; both were explicitly out of scope.

## Follow-up: "MIDI won't open in QuickTime / Apple Music" (2026-09-05)

**Not an export bug.** QuickTime Player and Apple Music on current macOS declare ZERO MIDI content
types (`CFBundleDocumentTypes` in both Info.plists) — neither app can open any `.mid` file, from any
source. QuickTime's "invalid format" and Music's silence are expected.

The exported file was verified independently of `@tonejs/midi`:
- `file(1)` → "Standard MIDI data (format 1) using 2 tracks at 1/480"
- Hand-parsed chunk-by-chunk: header length 6, both `MTrk` lengths exact, both tracks end with
  `FF 2F 00`, zero trailing bytes.
- macOS's own `AVMIDIPlayer` loads it AND plays it through the built-in synth — duration 6.600s,
  which matches the score exactly (11 quarter notes at 100bpm).

To actually hear a `.mid` on macOS: MuseScore, GarageBand/Logic, VLC, or a DAW. Apple's consumer
media apps are not an option.

**One real bug found while investigating and fixed:** `downloadFile` passed `data.buffer` to the
`Blob` constructor. A `Uint8Array` may be a VIEW onto a larger buffer, in which case `.buffer`
carries the surrounding bytes too and the downloaded file is corrupt. It happened to work because
`midi.toArray()` currently returns a full-buffer array — an implementation detail we were relying
on. Now slices to the view's own range. `src/lib/export/download.test.ts` covers it (the slice test
fails against the old implementation: 8 bytes written instead of 4).

Also added `midi.test.ts` "raw file structure" tests that validate the SMF WITHOUT `@tonejs/midi`,
since re-parsing with the library that wrote the file would round-trip a bad file cleanly.


---

## Fix: edit cursor stuck on the staff after passing through the playback lane

**Repro (reported):** place a note near the top of the staff, move up into the blank space above
it, brush the playback cursor's indicator, then keep moving up and out. The purple edit cursor
stays parked on the staff, and the staff keeps claiming arrow keys / paste, while the pointer is
somewhere else entirely.

**Cause:** `StaffCanvas` / `GrandStaffCanvas` ended a hover session only from the staff card's own
`onMouseLeave`. The playback comet's lane hit strip (`PlaybackComet`, solo-staff branch) is a
`position: fixed`, `pointer-events: auto` overlay that runs from the instrument-name row down to
just above the staff's guide lines — i.e. it floats over the card's own top padding, and it only
exists once the score has sounding content (hence "while the note still exists"). The pointer
therefore leaves the card *through* an overlay whose geometry is rewritten every animation frame,
and a boundary event that never lands (overlay repositioned, shown or hidden between mouse events)
leaves `hoverInfo` / `mouseInStaffRef` frozen with nothing to clear them.

**Fix:** extracted the leave cleanup into `leaveStaff()` (same body as before, now shared) and
added a window-level `mousemove` fallback in both canvases: while a hover session is live, any
mousemove whose target is not inside this staff card ends the session. Geometry decides, instead of
trusting a synthetic boundary event that an overlay can eat. Skipped in `readOnly` (review) mode,
matching the existing handlers.

**Verified:** `tsc -b` clean, `pnpm build` clean, `pnpm test` 224/224. The hover path itself is not
covered by tests (no component-render harness in this repo) — not exercised in a browser.

**Noticed, not fixed (out of scope):** `PlaybackComet`'s `tick` early-returns (`root.style.opacity
= '0'`) when there is no visual or the playhead is off the page, but the lane hit strips keep their
last geometry and stay `pointer-events: auto` — an invisible strip can linger over the score.

### Follow-up: parked playback lanes no longer swallow clicks

The three early exits in `PlaybackComet`'s frame loop only faded the overlay (`root.style.opacity =
'0'`) and returned. Opacity zero still hit-tests, and the early return skipped the reposition — so
each lane's `pointer-events: auto` strip stayed live, frozen at the screen coordinates it last held
(they are `position: fixed`, re-placed every frame). Scroll, re-page or open the sidebar after that
and the strip becomes an invisible band across the staff that eats note-entry clicks.

Replaced all three with a `park()` helper: fades the root, sets `display: none` on every lane
element (which also hides the `grab` target inside `wrap`), and clears the `hovering`/`hoverHit`
flags. No un-parking needed — the main path already assigns `display` to all five lane elements
every frame, so lanes return the moment there is a comet to draw. Drags are unaffected: they run on
window-level mousemove/mouseup, not on the strip.

**Verified:** `tsc -b`, `pnpm build`, `pnpm test` (230/230), eslint clean on the file.

# Audio export — WAV ✅ DONE

Added because MIDI is unplayable on stock macOS (see the follow-up above): QuickTime and Music
declare no MIDI types, so there was no way to HEAR an export without installing MuseScore or a DAW.
Both apps do declare WAV (`public.audio`, `com.microsoft.waveform-audio`), so this closes that gap.

## Design

- **Offline render, not a real-time recording.** `Tone.Offline` into an `OfflineAudioContext`; a
  10-second render takes ~1s once samples are cached.
- **Shares the performance layer with playback.** Extracted `performHead()` into
  `src/lib/audio/performance.ts` (velocity from part volume × dynamic × accent; staccato ×0.5,
  fermata ×1.8) and refactored `buildAndPlayScore` to use it, so a WAV cannot drift from what the
  Play button sounds. Pitch/timing already came from `buildSoundingSchedule`.
- **Samplers are rebuilt, not borrowed.** A Tone node belongs to its context, and `loadSoundFont`'s
  cache lives on the online one. The raw MusyngKite mp3s are fetched once (module-level cache,
  keyed by URL, so a second export is instant) and decoded by the offline context so sample rates
  match. `SAMPLE_URLS` and a new `sampleBaseUrl()` are exported from `soundfonts.ts` so exactly the
  samples playback uses are fetched.
- **Peak-normalized to -1 dBFS.** The raw render peaks near -20 dBFS, which sounds broken next to
  any other audio. One gain factor across all channels and the whole file, so relative dynamics and
  the stereo image are untouched — verified: per-second peaks stayed proportionally identical.
- 16-bit PCM stereo 44.1kHz, 3s release tail so final notes decay instead of being clipped.

## Registry change

`ExportFormat.build` may now be async and may return `null` ("nothing to write"). `exportScore` is
async and throws a readable message for an empty score. The dialog shows a live progress line
("Loading instruments… 46%" → "Rendering audio…") and disables its controls while busy.

## Verification

235 tests pass. `wavEncode.ts` is pure (plain `Float32Array`s, no Web Audio types) so the header,
size fields, interleaving, clamping and normalization are unit-tested in node. Driven end-to-end in
Chromium: exported through the real dialog in 1.1s with progress, no console errors. The output was
checked outside the app — `file(1)` says "RIFF … WAVE audio, Microsoft PCM, 16 bit, stereo 44100
Hz"; macOS `afinfo` reads 2ch/44100/Int16/10.2s; `afconvert` decodes it; measured peak is exactly
-1.0 dBFS with audio present between 2s and 7s. Empty score shows "There is nothing to export yet"
instead of saving silence.

## Limits

- MP3 is not offered — it would need an encoder dependency (lamejs). WAV is uncompressed, so a long
  orchestral score is large (~10MB/minute stereo).
- Sample fetching is sequential to avoid CDN throttling and to make progress meaningful; the first
  export of a given instrument is the slow one, afterwards it is cached for the session.
- Rendering is not cancellable from the UI (the `signal` option exists in `renderScoreToWav` but no
  Cancel button is wired to it).


## Multi-measure paste (spill across barlines)

- [x] `src/lib/editing/paste.ts` — pure `planPaste(ctx)` returning actions or `{ ok:false, reason:'no-space' }`
- [x] Greedy beat decomposition + barline splitting with ties
- [x] Wire `pasteFromClipboard` in StaffCanvas.tsx + GrandStaffCanvas.tsx to the shared planner
- [x] Distinct toast: "Not enough space" (paste) vs "Doesn't fit in measure" (note placement)
- [x] Unit tests in `src/lib/editing/paste.test.ts` (9 tests)

Review: paste no longer inserts at the cursor's gap — it flows into the free run starting at
the cursor's measure, so it never displaces existing notes or rests. Free run = tail of the
start measure + each following measure empty for that voice; it stops at the first measure
holding content and at the end of the piece. Events straddling a barline split into tied
fragments (`decomposeBeats`), so the copied rhythm survives under each measure's own time
signature. Voices are laid out independently. On failure nothing is applied.
