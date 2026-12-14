# Musical context pass — borderline pitch and rhythm (plan, 2026-12-13)

Not started. Do not treat this section as implementation notes for work already in the tree.

## Objective
Before the review pane is built, rewrite two kinds of near-miss so the page the user sees is already the corrected one:

1. A pitch one semitone off, already leaning that way, that the rest of the phrase makes implausible.
2. A tied sixteenth (or odd gap) in a phrase whose other onsets sit on a coarser grid, when the lateness matches that phrase.

The pass changes the notes. It is not a suggestion and it has no toggle. Spelling stays on `score.globalKeySig`. The melody key from `estimateMelodyKey` / `correctToMelodyKey` is the only scale this pass uses.

## Already in the tree (do not rebuild)
- `correctToMelodyKey` (`melodyKey.ts`): estimates the take's key; may shift the whole take one semitone when the median |cents| is past 35 and the cents are at the halfway point (≥ 45). Then `snapToKey` moves an **out-of-key** note that leans ≥ 25¢ toward an in-key neighbor. A note already in the key never moves. No key winner → no snap.
- `quantize` (`quantize.ts`): one Viterbi for the whole take. Position costs are fixed: bar 0, beat 0.15, eighth 0.9, sixteenth 2.2. Odd gaps (5, 7, 9… sixteenths) add 0.6. A silence ≥ `BREATH_SEC` (0.3 s) can become a rest.
- Legato / drawn slurs: `slurredIn` and `reattack` ride on the kept onset through `cleanNotes` and `quantize`. A pitch or rhythm change must keep those flags on the same onset.

What those pieces still miss, and what this pass is for:
- `snapToKey` will not move G→A or E→F when both pitch classes are in the estimated key. Neighbor context is the only signal.
- A single onset ~80 ms off a beat can buy a sixteenth because 2.2 nats is not enough, even when every other onset in the phrase is a quarter. The cost is the same in a run of sixteenths, so raising it globally deletes real sixteenths (`quantize.test.ts` already holds ±60 ms quarters and dotted rhythms; the hole is one outlier in an otherwise coarse phrase).

## Locked rules
- At most **one semitone** of pitch change. A whole tone (G heard as A) is out of scope.
- A candidate is illegal when the sung pitch is too far from its center:
  - note ≥ one eighth at the take tempo: residual > **65¢**
  - shorter note: residual > **80¢**
  - Residual to step `s` (±1) is `|relCents - 100·s|`. A centered note (about 0¢) is 100¢ from either neighbor and **cannot move**, long or short.
  - A long note must already lean by about 35¢ (60¢ from the neighbor). A short note must lean by about 20¢.
- No notes are added or deleted. `slurredIn`, `reattack`, and the cent fields stay with the onset. A pitch step subtracts `100·s` from `cents` and `relCents`, same as the whole-take shift.
- No estimated key → the pitch half does not run. The rhythm half still runs.
- In minor, "in key" is the same set `snapToKey` uses: natural minor plus raised 6th and raised 7th. A leading tone a semitone under the tonic is in key.
- The written signature is not changed. A G-major melody on a C score still spells F♯ as an accidental.
- User eighth-grid (`grid: 2`) stays in force. This pass does not put sixteenths back.
- Hand-set weights only. No second audio model, no learned fit, until the tests below are green and a real take still fails.

## Where it runs
```
detect → correctToMelodyKey (shift + snap)
      → contextual pitches (new; cents still present)
      → cleanNotes
      → quantize pass 1 (today's costs, whole take, tempo track)
      → per-phrase re-decode (new; tempo track frozen)
      → octave placement → notate with the score key → review
```
Pitch context lives in a new pure module `src/lib/transcription/context.ts`, called from `cleanTake` while `relCents` still exist. Rhythm context stays inside `quantize` so bar position and the frozen tempo come from one decoder. Re-estimate the melody key on the post-snap pitches; if that returns null, skip the pitch half.

## Pitch half
Phrase = notes between gaps ≥ 0.3 s (end of one note to start of the next). Each phrase is its own Viterbi. Candidates per note: the decoded pitch and ±1, minus illegal residuals.

Musical score, hand-set, same units as the acoustic score so one constant trades them off:
- Out of the estimated scale: a fixed penalty larger than a diatonic step.
- Interval to the previous kept candidate and to the next: diatonic second cheap, semitone inflection in the scale medium (so minor 2nds and leading tones are legal), skip dearer, leap dearer still.
- Filling the scale tone between two neighbors that are a third apart: a bonus on that middle candidate.
- In minor, a semitone below the tonic leading into the tonic is as cheap as any other in-scale second. The lowered 7th is legal too; the following tonic is what prefers the raised one.

Acoustic score: squared residual in cents to the candidate. The decoded pitch at `relCents` 0 has cost 0. The weights must be weak enough that an illegal residual never wins, and strong enough that a legal lean loses when both neighbors and the scale agree.

## Rhythm half
Pass 1 is today's `quantize`. Split the **kept** onsets into phrases wherever the sounded gap (end of the kept note's audio to the next kept onset) is ≥ 0.3 s. A staccato quarter whose next onset is still on the next beat stays in the phrase.

Dominant grid, from pass-1 positions, only if the phrase has **at least 4** onsets:
- ≥ 80% of onsets on the beat → beat grid (quarter in 4/4, dotted quarter in 6/8).
- else ≥ 80% on the next coarser subdivision that is not the sixteenth → that grid (eighths in 4/4).
- else no second pass.

Second decode of that phrase only. The local tempo from pass 1 is frozen. Position costs change and stay finite:
- Beat-dominant: sixteenth cost and odd-gap cost go up. Eighth cost stays, so a real off-beat eighth can still win.
- Eighth-dominant: sixteenth cost goes up. Eighth cost and the odd-gap cost for true eighth gaps stay.
- 6/8: "on the beat" means the dotted-quarter beat already in `beatUnits`. Do not tax the eighths a 6/8 lilt needs. Only the sixteenth gets more expensive.

The two acceptance cases below set the raised costs. One constant has to hold an ~80 ms late quarter on the beat **and** keep a sixteenth that was actually played on the sixteenth. If no constant does both, stop and say so; do not forbid sixteenths and do not snap note-by-note outside the Viterbi.

## Tests (write these when implementation starts; they are the spec)

### `src/lib/transcription/context.test.ts` — pitch, no audio
Construct `PitchEvent`s with `relCents`. Tempo 120 so an eighth is 0.25 s. Estimated key comes from the notes themselves.

| Case | Input | Expect |
|---|---|---|
| Leaning in-key neighbor | C major scale degrees, one long F (between D and the next F) at `relCents` −40, i.e. sung toward E. Decoded `C D F F G A B C` | Third note becomes E. Count unchanged. |
| Centered chromatic | Same line, that F at `relCents` 0 | Stays F. |
| Lean too small on a long note | Same F at `relCents` −20 (80¢ from E, past the 65¢ veto) | Stays F. |
| Short note, milder lean | Same F shorter than an eighth, `relCents` −20 (80¢, on the short veto) | Becomes E. |
| Real accidental | Long E♭ in C, `relCents` +5, neighbors that would "prefer" E | Stays E♭. |
| No key | Chromatic walk, one note leaning 40¢ | Nothing moves. `estimateMelodyKey` is null. |
| Leading tone kept | D minor line `D F A D E F G C♯ D`, C♯ long, `relCents` −10 | Stays C♯. Key is D minor. |
| Leading tone gained | Same line with C instead of C♯, C long, `relCents` +40, next note D | Becomes C♯. |
| Breath isolates phrases | Two scales separated by ≥ 0.3 s. Only the second has a leaning miss | The first phrase is unchanged. |
| Flags survive | The moved note has `slurredIn` or `reattack` | The flag is still on that onset. `cents` / `relCents` shift by the step. |
| No whole-tone | Long G at `relCents` +40 between F and A (A is two semitones up) | Stays G. A is not a candidate. |

Regression, already in `melodyKey.test.ts`: the ±45¢ whole-take shift, the −40¢ stay, the chromatic walk, G-major F♯, and A-minor vs C-major estimation all stay as they are. The new pass runs after that shift and must not undo it.

Spelling, in `pipeline.test.ts` if it is not already asserted: a G-major line transcribed with `keySig` C puts F♯ on the staff as an accidental and leaves the preview signature at C.

### `quantize.test.ts` — new `describe`, plus the file's current tests stay green
Click on, tempo 120, `beatZeroSec` 0, 4/4, unless a row says otherwise. A sixteenth is 125 ms.

| Case | Input | Expect |
|---|---|---|
| One late quarter | Eight quarter onsets exact, except onset 5 at +80 ms | All eight onsets on quarters. No tied sixteenth. |
| Real sixteenth | Quarters, plus one dotted eighth + sixteenth whose onset is actually on that sixteenth | The sixteenth remains. The quarters remain. |
| Next phrase is sixteenths | The quarter phrase, then ≥ 0.3 s of silence, then eight exact sixteenths | Quarters stay quarters. Sixteenths stay sixteenths. |
| Eighth phrase | Eight eighths, one onset +40 ms | Still eighths. Not quarters, not sixteenths. |
| Too short to adapt | Three quarters, the middle one +80 ms | Whatever pass 1 already does. The phrase grid does not rewrite it. |
| Eighth grid option | `grid: 2` and a late onset | No sixteenth appears. |
| 6/8 lilt | The existing 6/8 row (quarter-eighth, dotted quarters, small jitter) | Unchanged. |
| Odd gap | Eight quarters, one onset 50 ms early | Still quarters. No 5- or 7-sixteenth gap. |

These existing rows must stay green without being loosened: ±60 ms quarters at 100 bpm, dotted rhythms at ±25 ms, even quarters with no click, the slurred-in off-pitch start that is absorbed, and the real dotted-eighth + semitone sixteenth that is kept.

## Gate
- New tables above, all green.
- `npx vitest run src/lib/transcription` and `npx tsc -b` clean.
- `detect.test.ts` pitch sequences unchanged on fixtures that are already in tune (a centered diatonic note does not move).
- No eval-harness synth take in this slice. Add one only after the pure tests pass, for a line that the unit tests already describe.

## Out of scope
Adding or deleting notes, triplets, changing the page's key signature, an LLM or a second audio net, and refitting weights on saved corrections. Weight fitting is a later slice and only if a hand-set constant cannot satisfy both the late-quarter row and the real-sixteenth row.

---

# Transcription: articulation + note-edge accuracy across instruments (plan, 2026-12-12)

## End goal
One decoder that transcribes **voice, winds, bowed strings, and plucked/keys** from a mic or an upload,
with note boundaries placed where the player articulated and every note's pitch read from its stable
part. "Done" means all of these hold on the eval harness, and Phase 6 passes on real takes:

| Gate (eval harness, all takes) | Target |
|---|---|
| Existing 36 voice takes: pitch errors / extra or missing notes / onsets / lengths | stay **0 / 0 / 0 / 0** (1 known legato flat-start onset allowed) |
| New instrument takes: extra or missing notes | **0** on clean takes, ≤ 1 per take at SNR 14 |
| Boundary onset F1 (±50 ms, before quantizing), every source family | ≥ **0.97** |
| Repeated same-pitch notes (tongued, re-bowed, re-struck, "la-la") | ≥ **98 %** split, **0** false splits on held notes with vibrato/tremolo |
| Edge errors: a note's attack or release read as a separate note | **0** on edge-stress takes |
| Offset error (median, articulated notes) | ≤ **30 ms** |
| Decode time | ≤ **0.5 s per 60 s** of audio |
| vitest + `tsc -b` + build + lint | clean |

**The two problems this plan fixes.**
- **Articulation vs. a held note.** Re-attack detection (`contour.ts` `reattacks`, `mergeDropouts`) is a chain of
  fixed, voice-tuned "level dips then recovers" rules: 9 dB dip, 8 dB V-dip, 1.8× the typical dip, pieces of at least 93 ms. Plucked and keyed sources
  re-strike while the level is decaying (no dip). Tongued winds leave 15–40 ms gaps that the 23 ms RMS window
  smooths away. Bow changes show mostly as noise, not level. The re-attack search also runs only
  inside same-pitch runs, after pitch has been decided.
- **Note edges read as other notes.** Attacks have tolerant states in the Viterbi and `absorbScoops`;
  **releases have nothing**. A fall-off, a breath sag or a decaying string into silence emits a short wrong
  note. The 4-frame decoder minimum and the half-16th minimum in cleanup only catch the shortest of these. Core pitch skips a fixed
  25 % / 15 % of the note instead of following where the pitch is actually stable.

**The approach (the user's idea, generalised).** Segment by articulation first, then decode pitch within the segments:
articulation evidence becomes a per-frame boundary probability fed INTO the Viterbi. Changing note is
cheap at a likely boundary and expensive between boundaries, so each articulated segment collapses
to its stable pitch (attack and release included). Slurs are handled inside a segment by a change rule that
requires a stable plateau on both sides of the change.

Order: measure first (Phase 0), then the cheap edge fixes that don't depend on articulation (Phase 1),
then the new articulation signal (2–3), then wire it into the decoder (4), then per-source tuning (5),
then real-world verification (6). Each phase must keep every earlier gate green.

## Progress (2026-12-13)
The plan is implemented, with the deviations listed below. Phases 0–3 and 5 are done, plus the
click-bleed and real-take feedback parts of Phase 6. Phase 4's cuts are post-hoc rather than inside
the Viterbi.

| Eval (boundaries on the cleaned line) | Baseline (73 synth takes) | After Phase 1 (91 takes) | Now (91 takes, source Auto) |
|---|---|---|---|
| Onset F1: voice / wind / bowed / plucked | 0.974 / 0.845 / 0.769 / 0.727 | 0.985 / 0.806 / 0.726 / 0.735 | 0.984 / 0.948 / 0.922 / 0.993 |
| Repeats split | 138/193 | 158/315 | 299/315 |
| Edge errors (attack/release) | 8 / 36 | 11 / 20 | 2 / 23 (release/sag takes: 0) |
| TOTAL pitch errors / extra or missing notes | 72 / 72 | 158 / 158 | 18 / 15 |
| Median offset error | 4 ms | 4 ms | 4 ms |
| Decode time, real takes | — | — | 0.42–0.50 s per 60 s |

Baseline has no soundfont takes; the later columns include 16. Edge counts before 2026-12-13 also
counted correct-but-late notes as attack edges.

**What was built:**
- **Phase 0:**
  - stress takes for tongue, bow, pluck, release, sag, slur step and click bleed, plus guard takes;
  - a Node soundfont renderer (`instruments.ts`, mpg123-decoder) with 16 humanised piano, guitar,
    trumpet, sax, flute, horn, violin and cello takes;
  - boundary metrics (`boundaries.ts`): onset F1, signed onset bias, offset error, edge classes,
    repeat splits;
  - `scripts/transcription-eval/time-decode.ts` for per-stage timing.
- **Phase 1:**
  - release chain in `viterbiNotes`, exiting only to silence (exiting into a note swallowed a legato
    semitone 16th);
  - `absorbTails`;
  - stability-weighted `corePitch`.
- **Phase 2:** `cues.ts`, covering fine level, SuperFlux (two real frames per complex FFT), rise and
  aperiodicity.
- **Phase 3:**
  - `boundary.ts` candidates with 13 features and a 13→8→1 MLP. Logistic regression could not separate
    breathy/tremolo wobble from soft instrument attacks.
  - Weights in `boundaryModel.ts`, refit with `pnpm eval:transcription --fit`.
  - `calibrate()` may only RAISE the threshold (0.5–0.8). At a 0.3 floor, piano beating on the first
    real keys take was cut as two re-strikes.
- **Click bleed (from Phase 6):**
  - the metronome schedule goes to the worker (`clicks.ts`);
  - contour bins on click partials are excluded while a click sounds;
  - a boundary on a click needs p ≥ 0.95, and to split a same-pitch run it also needs a level dip
    3 dB beyond the take's typical dip.
- **Phase 4 (partial):** same-pitch runs are cut at accepted boundaries, with pieces of at least
  9 frames. `mergeDropouts` and `slurredIn` use the boundaries. `monophonicDecoder` runs everything
  up to the threshold once, then segments per threshold floor.
- **Phase 5:**
  - `profiles.ts` sets the articulation-threshold floor per source: voice 0.5, wind 0.3, bowed 0.4,
    plucked 0.5.
  - `source.ts` guesses the source from note-body level slope and pitch wobble. Steady pitch with
    decay means plucked, steady pitch with a held level means wind, anything else means voice.
  - "Sound source" select in the setup step, plus "Heard as" in the review footer. Changing it
    re-decodes in the worker from the kept posteriors; the model does not re-run.
- **Phase 6:**
  - "Save take (dev)" stores `proposed` and `corrected` notes. `--wav` scores against your
    corrections, so real takes get ground truth from simply fixing the preview.
  - `localTypicalDip` now ignores silence. The gated floor counted as 0 dB dips near rests and the
    take's end, which caused the tremolo tail split.
  - Model refit.
- **Tests:**
  - `source.test.ts` covers the source guess and threshold floors.
  - `detect.test.ts` now also runs the full audio path on 9 fixtures, using re-synthesised PCM.

**Tried and dropped:**
- **Snapping note starts to the fine level rise (Phase 4 "boundary timing").** Voice starts are
  already +6 ms. Sustained soundfont starts are +17–50 ms because the samples swell in, so the
  steepest rise is that late too. Snapping changed nothing there and cost violin F1.
- **"A re-attacked piece must regain the level"** never fired on any take.

**Not done, by decision:**
- **Soft cuts inside the Viterbi and `validateSlurs`.** The remaining misses are candidates the
  model scores low, which soft cuts would not change. No slur take fails today.
- **Key prior.** Every remaining pitch error is a split or merge, not a wrong pitch. The flat-start
  takes already quantize correctly.

**Still failing the End goal:**
- **Wind (0.948) and bowed (0.922) F1, repeats 299/315.** The misses are soft-tongued trumpet and
  sax and détaché violin and cello soundfont repeats with no level dip and little flux (p 0.1–0.5).
  On violin they are the take's first repeats, where the "typical" flux and dip are made of the
  repeats themselves.
- **`snr8_tremolo12_vib60`:** two tail splits. SNR 8 is beyond the gate.
- **`click_bleed_halves`:** the last note splits.
- **`attack_legato_flat100`:** a known failure.
- **guard_tail16ths:** phrase-final 16ths before a rest are quantized as 8ths. This is the quantizer,
  not the decoder.
- **Decode time:** right at the 0.5 s per 60 s budget on the keys take.
- **Real takes:** need corrected saves. The keys take is auto-detected as piano and reads cleanly.
  The G5→F5 at 8.7 s is real; the F5 is the stronger pitch from 8.77 s. Voice take 3 keeps a C3
  re-attack at 6.98 s, which has a real ≥ 6 dB level drop.

## Phase 0 — Measure instruments and boundaries  [~1.5 days]
- [ ] **Instrument takes from real samples.** The app's soundfonts (MusyngKite mp3, gleitz CDN) via a
      Node renderer in `scripts/transcription-eval/render.ts`: fetch each instrument's `-mp3.js` once into
      `.cache/`, decode with a pure-JS mp3 decoder (dev dependency), schedule notes from a `Take`
      with exact ground truth. (`renderScoreToWav` uses Tone.Offline: browser only.) Families and takes:
      - keys/plucked: piano, guitar (nylon) — repeated notes at 8ths/16ths, legato scale, staccato
      - winds: flute, trumpet, clarinet — repeated tongued notes, legato (slurred) scale, mixed
      - bowed: violin, cello — détaché repeats, legato scale
      Soundfont samples are too clean. Add humanisation: per-note detune ±15¢, timing sd 15 ms, and
      SNR 20 / 14 room-noise variants (reuse `room`).
- [ ] **Synthetic articulation stress takes** (extend `takes.ts` `synth`, bump `SYNTH_VERSION`):
      - `tongue: { gapMs, noise }`: a 15/25/40 ms gap with a short noise burst ("t"); soft "d" = 6 dB dip, no gap
      - `bow: { noiseMs, dipDb }`: bow-change noise burst, 0–3 dB level change, pitch unbroken
      - `pluck: { decayDb }`: exponential decay; re-strike from the decayed level, no dip
      - `release: { cents, dur }`: pitch fall at note end (−100/−200¢ over 80–150 ms), into silence
      - `sag: { cents }`: wind-style flattening as the level fades
      - `slurStep`: legato step with a 30–60 ms transition, no level change (must NOT be cut as articulation,
        must still change note)
- [ ] **Boundary metrics** in `run.ts`, measured on raw `detectNotes` output before `transcribe`:
      onset precision/recall/F1 at ±50 ms, median |offset error| for articulated notes, and pitch
      errors classified as **attack / middle / release / whole-note** (a wrong-pitch segment within
      120 ms of a true onset or offset is an edge error). Per-family summary rows plus a TOTAL row.
- [ ] Ground-truth boundary labels for real takes: `--wav file.wav --truth file.truth.json`
      (onsets/offsets/midi, written by hand or exported from a corrected preview). Collect ≥ 10 real
      takes (voice ×4, wind ×2, strings ×2, piano/guitar ×2) via "Save take (dev)" into
      `scripts/transcription-eval/real/` (gitignored if large; keep a manifest).
- [ ] Record the BASELINE table for all of the above in this file before changing any decoder code.

**Gate:** harness runs all families in < 2 min cold, seconds cached; baseline recorded.

## Phase 1 — Note edges: release states, tail absorption, stability-weighted pitch  [~1 day]
Independent of articulation work; likely the biggest quick win on "edges read as another note".
- [ ] **Release chain in `viterbiNotes`**: `RELEASE_FRAMES` (≈ 10, 116 ms) states per note, entered
      only from the note's held state, pitch may wander `RELEASE_SIGMA` (≈ 1.2 st) at a small per-frame
      cost, exits ONLY to silence or to a new note's attack chain (never back to held). Mirror of the attack chain.
      State count grows from 1 + 88·11 to 1 + 88·21 states: check the decode-time gate.
      Restrict notes to ±30 semitones of the take's median pitch if it is too slow.
- [ ] **`absorbTails`** (counterpart of `absorbScoops`): a short segment (≤ 10 frames), joined to its predecessor,
      followed by silence (≥ 2 frames), whose pitch sweeps AWAY from the predecessor (≥ 0.2 st) or is
      ≤ 6 frames → merged into the predecessor. A short held final note (stable pitch) stays.
- [ ] **Stability-weighted core pitch** (replaces the fixed `skipA`/`skipB` in `decodeMonophonic`): frame weight =
      salience × 1 / (1 + |dp/dt| / 0.05 st per frame), excluding decoded attack/release frames, weighted
      median. `cents`/`relCents` come from the same estimate.
- [ ] Unit tests on stress takes: `release_fall200`, `sag_wind`, plus guards (a real short final note,
      a fast run ending on a 16th).

**Gate:** 0 edge errors on release/sag takes; existing 36 voice takes unchanged.

## Phase 2 — Articulation cues from the audio  [~1.5 days]
New pure module `src/lib/transcription/cues.ts`, computed from PCM in the worker next to `frameEnergyDb`,
all resampled onto model frames (`frameToTime`), with per-frame values at fine resolution kept for timing.
- [ ] **Fine level envelope**: RMS at hop 64 (2.9 ms), 256-sample window, noise-floor subtracted like
      `voiceLevelDb`. Gives gap depth/length for tongued notes and exact onset times.
- [ ] **SuperFlux onset strength** (Böck & Widmer 2013): log-magnitude STFT (1024 window, hop 64), a max filter across 3
      frequency bins on the previous frame before differencing, so vibrato does not register as flux; half-wave rectified sum.
- [ ] **Rising-edge cue**: positive slope of the fine level over 10–20 ms, normalised by the
      preceding 50 ms level. Catches plucked/piano re-strikes where there is no dip.
- [ ] **Aperiodicity**: YIN cumulative-mean-normalised difference minimum at the decoded f0's lag
      (cheap: one lag region, not a full search), per model frame. Consonants, tongue strikes and bow
      changes go noisy even when the level holds.
- [ ] **Pitch-continuity break**: from the existing `pitch`/`salience`. A NaN, a salience drop, or a > 50¢ jump
      that recovers within 60 ms.
- [ ] Performance budget: all cues together ≤ 0.15 s per 60 s in the worker. Unit tests per cue on
      synthetic PCM (gap, noise burst, re-strike, vibrato-only, tremolo-only).

**Gate:** on Phase 0 takes, every true articulation has at least one cue above its no-articulation 99th
percentile. Report per-family cue distributions (true boundaries vs. held-note frames) in this file.

## Phase 3 — Fused boundary score with per-take calibration  [~1.5 days]
- [ ] **Candidates**: local maxima of (SuperFlux + rising edge + onset head) and local minima of the fine
      level, merged within 25 ms. Features per candidate: dip depth relative to the note's typical dip (`typicalDip`), gap
      length, flux, rising edge, aperiodicity peak, continuity break, onset-head value, salience dip.
- [ ] **Score** = logistic model over the features. Fit offline with `scripts/transcription-eval/fit-boundaries.ts`
      on labelled candidates from all Phase 0 takes (synthetic + real). Commit the weights as constants
      in `cues.ts` along with the fit report (per family precision/recall). No runtime ML dependency.
- [ ] **Per-take calibration**: the candidate scores in one take are bimodal (wobble vs.
      articulation). Shift the decision threshold to the Otsu split of the take's own score
      distribution, clamped to [0.3, 0.7] probability so a take with no repeated notes (all one mode)
      doesn't invent boundaries. Generalises `typicalDip` / `DIP_STANDOUT` to every cue.
- [ ] Output: `boundary: Float64Array` (per model frame, 0–1) and `onsetSec[]` (fine-resolution times of
      accepted boundaries).
- [ ] Tests: vib70, tremolo12/9, wobble60 → no boundary inside notes; tongue/bow/pluck/"la-la" →
      ≥ 98 % recall.

**Gate:** boundary F1 ≥ 0.97 per family, measured on boundaries alone (not yet in the decoder).

## Phase 4 — Articulation-first decoding (soft cuts in the Viterbi)  [~2 days]
- [ ] `viterbiNotes` takes `boundary[t]`. Transition costs become frame-dependent:
      - note → **different** note: `changeCost · (1 − b) + lowCost · b`. Between boundaries the change is
        `changeCost × INSIDE_MULT` (≈ 1.5–2). At a boundary it is cheap.
      - note → **same note's attack** (a re-articulation): allowed only with cost `reCost − k·log b`. This
        folds re-attack splitting into the decoder.
      - Attack chain entry remains the only way into a note, so every articulated segment gets one attack.
- [ ] **Slurs inside a segment**: a pitch change with no boundary needs a stable plateau on both sides
      (≥ `max(7 frames, ⅓ of a 16th at the decoded tempo)` within ±0.4 st of each note) and a monotonic transition.
      Enforce as a post-check `validateSlurs` that merges a failing change into the longer neighbour
      (replaces `absorbWander` + most of `absorbGlides`; keep them until the eval proves the replacement).
- [ ] **Boundary timing**: segment start = the fine `onsetSec` when a boundary is within ±40 ms. Otherwise
      (slur) the midpoint of the pitch transition. End = where the fine level falls 15 dB below the
      note's peak, or the next onset, whichever is first (plucked sources: see Phase 5).
- [ ] Remove the post-hoc `reattacks` pass and the energy-dip parts of `mergeDropouts` once their takes pass
      through the decoder. Keep the dropout rejoin only for pitch-track gaps with no boundary.
- [ ] `PitchEvent.reattack` / `slurredIn` now come from the boundary decision (same meaning, so
      `clean.ts` and `quantize.ts` are unchanged). Add `boundaryProb` for debugging in `--wav` output.

**Gate:** every row of the End goal table except decode time on real takes; voice takes still 0/0/0/0.

## Phase 5 — Source profiles  [~1 day]
- [ ] `SourceProfile = 'voice' | 'wind' | 'bowed' | 'plucked'`: per-profile overrides of cue weights,
      Viterbi `sigma` (vibrato tolerance: voice 0.45, wind/bowed ~0.35, plucked ~0.25), attack/release
      chain lengths, offset rule (plucked: end = next onset or a decay to −30 dB; no dropout rejoin).
- [ ] **Auto-detection** in the worker from the first notes: post-onset decay slope (exponential decay →
      plucked), vibrato depth/rate, attack transient sharpness (flux peak width), aperiodicity at onsets.
      Confidence below a threshold → fall back to a neutral profile.
- [ ] UI: "Source" selector in the transcription setup step (Auto default; Voice / Wind / Strings /
      Piano·Guitar), stored with the take in `TranscriptionSettings` (separate from the target
      instrument `range`). Re-decoding on change needs the posteriors and cues kept in memory: the worker
      returns them, and `detectNotes` re-runs on the main thread (pure).
- [ ] Refit Phase 3 weights per profile if one shared model misses the per-family gate.

**Gate:** auto-detection picks the right family on ≥ 90 % of eval takes; with the right profile
forced, each family passes; with Auto, no family regresses vs. forced by more than 1 error.

## Phase 6 — Musical prior + real-world verification  [~1 day + testing]
- [ ] **Key/interval prior in the Viterbi**: entering an out-of-key note costs +`KEY_COST` (small, ≈ 0.5),
      intervals > an octave +`LEAP_COST`. Keep `snapToKey` as the post-check; confirm the chromatic in-tune
      take and `key_F_bnatural_intune` are untouched.
- [ ] **Review-pane feedback log (dev)**: when the user merges/splits/re-pitches notes in the preview,
      append {time, action, before, after} to the "Save take (dev)" JSON. This turns real corrections into
      labelled boundary errors for refitting.
- [ ] **Real-take pass**: the ≥ 10 Phase 0 real takes plus fresh ones in Chrome (wired + Bluetooth
      headphones, mic + upload): every End goal row. This replaces/absorbs the open Phase 4 human
      verification below.
- [ ] Final review table (baseline vs. each phase) appended here.

## Out of scope / later
- Replacing Basic Pitch or adding a second model (ROSVOT/VOCANO-style onset/offset networks): only if
  Phase 4 misses the gate on real takes and the failures trace to the posteriors, not the decoding.
- Polyphonic sources (chords on piano/guitar): still decoded as one voice.
- Triplets/swing: Phase 3 of the plan below, unchanged.

---

# Transcription accuracy — pitch + rhythm (plan, 2026-12-12)

Research (two agents, real Basic Pitch on synthetic sung takes) found one shared root cause and a set
of rhythm-specific bugs:
- **The monophonic decoder is not wired in.** `contour.ts` `decodeMonophonic` (Viterbi over notes,
  tuning track, re-attack splitting, glide absorption, +1 contour-bin calibration) has no callers.
  `basicPitch.worker.ts:43` still runs Basic Pitch's polyphonic `outputToNotesPoly`. Shipped path:
  2–12 pitch errors per 16-note take (wide vibrato: 25 notes out for 16 sung); decoder: 0 errors on 10/13.
- Rhythm: gaps > 2 bars clamped (`quantize.ts:93,128`) shift everything after; first note forced to
  bar position 0 (`:110,:171`) mis-bars pickups; the click only scores the FIRST note (`:110-116`);
  proportional `SUSTAIN` rest rule turns breaths into note+rest (`:197-213`); `outputLatency` always
  reads 0 through standardized-audio-context and input latency is ignored (`useTranscriptionCapture.ts:127-129`).
- Baseline: `npx vitest run src/lib/transcription` → 80/81; the failure is the stale octave test
  (`clean.test.ts:37`, 0.4 s note vs `OCTAVE_BLIP_MAX` 0.15 s).

Order matters: build the measurement harness first so every later step is judged on numbers, then
fix detection (it changes what rhythm sees), then rhythm.

## Phase 0 — Measurement harness  [~0.5 day]
`/tmp/bp` and `/tmp/rhythm-exp` hold the agents' generators/evaluators; `/tmp` is volatile, so copy first.
- [x] `scripts/transcription-eval/takes.ts` (as built): seeded synthetic takes (harmonic voice-like tones). Pitch
      set: clean, vib ±30/±70¢, flat 40¢ + vib, drift 0→−80¢, sharp 55¢, scoop −100/−200¢, breathy,
      jitter, weak fundamental, low male, legato glides. Rhythm set: long note+rest (40/48 16ths),
      repeated notes with 15/25/35 ms gaps, detached quarters at 55–60 %, half + 350 ms breath,
      140 bpm with 250 ms gaps, pickup on beat 4 / on "and of 4", 3/4 Happy Birthday, ±30/±45 ms jitter.
      Each take carries its ground truth (midi, onset/length in 16ths).
- [x] `scripts/transcription-eval/run.ts` (as built; `pnpm eval:transcription [filter] [-v]`, posteriors cached in `.cache/`): run the real model in Node, then the SAME pure code the
      worker uses (see 1.1) and `transcribe()`. Report per take: note count, pitch edit distance,
      onsets exact (in 16ths), lengths exact. `npm run eval:transcription`. Not part of vitest (slow).
- [x] Vitest fixtures (vib70, sharp55, drift, scoop200, legato glide; ~140 KB each): posteriors for ~5 short takes (clean, flat40+vib, vib70, repeated notes,
      drift) stored compactly (uint8-quantized, gzipped, ≤ ~200 KB each) in
      `src/lib/transcription/__fixtures__/` with a tiny loader. Lets CI test the decoder on real
      model output without running the model.
- [x] Record the baseline numbers table here before changing anything (see Review below).

## Phase 1 — Pitch  [~1.5–2 days]

### 1.1 Wire the decoder  [SMALL — biggest single win, also fixes rhythm P2/P3]
- [x] New pure `src/lib/transcription/detect.ts`: `detectNotes({frames, onsets, contours}, pcm)` →
      `decodeMonophonic({...post, energyDb: frameEnergyDb(pcm, frames.length)})`. Worker becomes:
      collect posteriors → `detectNotes` → post. Drop `outputToNotesPoly`/`addPitchBendsToNoteEvents`/
      `median`/`CONTOUR_BINS_PER_SEMITONE` from the worker. Eval harness imports `detectNotes` so
      it measures exactly the shipped path.
- [x] `frameEnergyDb` indexes samples as `f * HOP`, ignoring the ~3 ms-per-2 s window offset that
      `frameToTime` applies. Locate each frame's window via `frameToTime(f) * SR` instead (keeps
      energy dips aligned with onset peaks on long takes).
- [x] Check `cleanNotes`' `minAmplitude` 0.25 against the decoder's amplitude scale (mean `near`
      activation, not Basic Pitch's) on the harness; retune if quiet real notes are dropped.
      → 0.25 kept (no harness note dropped). Added an energy silence gate (frames > 30 dB below the
      take's 95th percentile are unvoiced) for ghost low notes in near-silence.

### 1.2 Stop `clean.ts` second-guessing the decoder  [SMALL]
The decoder already applies a tuning track and Viterbi stability; `clean.ts` re-rounds against its own
±4 s median (`:64`) and runs the "longer fragment owns the pitch" ±1 sliver merge (`:102-104`).
- [x] Use `midiNote` as decoded (no re-rounding); delete `tuningOffsets` and the ±1-semitone sliver
      merge (scoops it used to hide are now absorbed in the decoder: `absorbScoops`). Keep: amplitude filter, monophony guard, same-pitch merge (respects `reattack`, which
      the decoder now sets), octave fix, minimum length.
- [x] Update `clean.test.ts` for the removed passes.

### 1.3 Octave robustness  [SMALL]
- [x] `viterbiNotes`: extra change cost for a direct ±12 (±11..13) jump between voiced notes, so a
      harmonic-dominant stretch can't flip octaves cheaply.
- [x] Octave-blip fix stays length-capped (documented intent: 69-57-69 leaps are real). Fix the stale
      test: use a 0.1 s blip, and add a test that a 0.4 s octave leap-and-back is preserved.

### 1.4 Key-aware tuning anchor  [SMALL–MEDIUM]
`tuningTrack` anchors where the take starts; a singer uniformly ~55¢ sharp decodes a whole semitone
up (16/16 wrong, internally consistent). The decoder's `cents` then sit near ±50 on every note.
- [x] Pure `anchorToKey(events, keySig)` in `transcribe()` before `cleanNotes`: only when the
      duration-weighted median |cents| > ~35 (anchor ambiguous), score shifts {−1, 0, +1} by
      duration-weighted diatonic fit to `keySig`; shift only if the fit improves by a clear margin
      (≥ 25 % of note time). Pure and re-run on key change like the rest of `transcribe`.
- [x] Tests: sharp-55 take → correct in its key; chromatic in-tune melody → never shifted.

### 1.5 Regression tests on real model output
- [x] Decoder tests over the Phase 0 fixtures: exact pitch sequences for clean / vib30 / flat40 /
      drift / vib70; repeated notes preserved.

**Gate:** eval harness shows 0 pitch errors on the takes the agents measured (except legato/−200¢
scoop repeated-note cases, tracked under 2.6), and all vitest green.

## Phase 2 — Rhythm  [~3–4 days]

### 2.1 Long gaps  [SMALL]
- [x] `quantize.ts`: `maxK` from the data — `max(2*cap, ceil(maxIOI / tau[0] * 1.3) + 1)`, bounded
      at 8 bars. The per-IOI `kLo..kHi` window already keeps compute proportional.
- [x] Test: quarters, then note+rest spanning 40 and 48 16ths → next onset at 56 / 64, later notes unshifted.

### 2.2 Keep the decoded bar position (pickups)  [SMALL]  ← needs your OK (behaviour change)
- [x] Use the first kept note's decoded `p` as its onset instead of 0 (`:171`), so the first bar gets
      leading rests and barlines land right. `startSec` → the first BAR's recording time
      (`on[kept0] − p0 · localTau[0]`); check A/B alignment in ReviewPane/TranscriptionDialog.
      → Per your call: only the position WITHIN the beat is kept (`p mod beat`), so a 16th pickup
      is three 16th rests + the pickup, never a near-empty bar. `startSec` = that beat's start.
- [x] Without a click: let the first note take any position with `posCost` + a mild extra cost,
      instead of forcing p = 0 (`:110`). The metrical prior over the whole take then picks the
      downbeat. The Lead-in rest button stays for manual correction.
- [x] Tests: 16th pickup (click and free tempo), eighth pickup on "and of 4" (harness).

### 2.3 Score every note against the click  [MEDIUM]
- [x] When `beatZeroSec !== null`, add a per-transition phase term for the landing note j at p2:
      Student-t on the circular distance between `(on[j] − lag − beatZero)/unitSec0` and `p2`
      (same form as today's first-note term). Precompute per (j, p). Weight vs the IOI term and
      the CLICK_PHASE_SD are tuned on the harness (they partly double-count).
- [~] Tests: mixed 8th/dotted at ±45 ms jitter with click → ≥ 45/50 seeds exact (today 14/50);
      ±30 ms → 50/50 (today 41/50).
      → Reached 25/50 at ±45 ms and 44–46/50 at ±30 ms (CLICK_IOI_WEIGHT 0.25, CLICK_PHASE_SD 0.05).
      The target was unrealistic: at ±45 ms Gaussian, ~10 % of onsets land > half a 16th off, and the
      line contains a real 16th the metrical prior cannot protect. Looser phase SD trades ±45 ms
      gains (30/50 at 0.1) for losses on 16th figures (38 → 30/50), so 0.05 stays.
      Plus self-estimated residual lag (two-pass: loose decode → median phase residual → tight decode).

### 2.4 Rests from seconds, not proportions  [SMALL]
Replace `SUSTAIN`-based `noteLength` with absolute rules (starting constants, tune on harness):
- rest only if `gapSec ≥ BREATH_SEC (0.3)` AND `gapSec − RELEASE_SEC (0.12) ≥ 2 grid units`;
- then the note value = nearest SIMPLE value to `(soundSec + RELEASE_SEC) / tau`.
- [x] Pass `nextOnsetSec` into `noteLength` (last note keeps a proportional 0.85 sustain: no next onset to measure a gap against). Target cases (become tests): quarters at 55–60 % → quarters;
      half + 350 ms breath → half; 140 bpm quarters with 250 ms gaps → quarters; quarter sung over a
      half-note IOI (0.6 s sound, 0.6 s gap at 100 bpm) → quarter + quarter rest; staccato 0.15 s on
      quarter spacing → eighth + eighth rest.

### 2.5 Latency compensation  [SMALL; calibration MEDIUM]  ← calibration needs your OK
- [x] Read real latencies: read the browser context behind Tone's wrapper (`_nativeAudioContext`,
      no context swap needed) so `outputLatency` is readable; add input latency from `track.getSettings().latency` when present.
      beatZero-in-recording = `beatZeroCtxTime + baseLatency + outputLatency + inputLatency − firstSampleTime`.
- [—] (declined: reported latency + self-estimated residual instead) Optional tap calibration in the setup step: 8 clicks, user claps/says "ta" along; energy
      onsets → median offset → `localStorage['aria.transcription.latencyMs']`, applied additively
      and replacing the fixed `CLICK_LAG` when present.

### 2.6 Leftovers
- [x] Repeated notes in pure legato / heavy scoops (decoder loses them): in `reattacks`, also accept
      an onset peak + contour-salience dip, or a > 100¢ pitch dip inside a same-note run.
      → Done as an energy-only dip (≥ 8 dB local minimum) since the model shows nothing there. Guard
      against splitting vibrato with the vib70 fixture.
- [x] Review-pane playback uses `detectedTempo` (not the typed tempo) for click-less takes.

**Gate:** eval harness rhythm set: all onsets exact on the no-jitter takes, pickups barred right,
long-gap takes unshifted; jitter targets in 2.3 met; vitest + `tsc -b` + build clean.

## Phase 3 — Triplets / swing  [3–5 days]  ← optional, needs your OK
- [ ] Triplet grid states (12 per beat) with a complexity penalty in `quantize.ts`; tuplet output
      through `notate.ts` (currently throws below a 16th grid) and `rests.ts`.

## Phase 4 — Human verification
- [ ] Real singing in Chrome (wired + Bluetooth headphones): scale, a held vibrato line, repeated
      notes, a melody with a pickup and a long rest. Compare against the eval harness numbers.

## Review (2026-12-12)
Eval harness, 21 synthetic takes (13 pitch, 8 rhythm), real Basic Pitch model → shipped code path:

| | pitch errors | extra/missing notes | onsets wrong | lengths wrong |
|---|---|---|---|---|
| Baseline (polyphonic path) | 81 | 41 | 258 | 258 |
| Decoder wired (Phase 1.1) | 22 | 6 | 55 | 69 |
| Final | 0 | 0 | 0 | 0 |

Pickup leads exact (16th pickup → 3 sixteenth rests; 8th on "and of 4" → 2). Click-jitter (exp.ts,
50 seeds each): quarters ±30 ms 50/50, mixed ±30 ms 44–46/50, ±45 ms 25/50, 16th figures 49/50 at 90 bpm.
vitest 429/429, `tsc -b` + build + lint clean. Browser (headless Chrome, upload path through the real
worker): vib70 and the free-tempo 16th pickup both transcribe exactly; preview plays at the decoded ♩=91.
Still open: Phase 4 (real voices, wired + Bluetooth headphones) and Phase 3 (triplets, deferred).

### Follow-up: one sung note split into two short notes (real-voice testing)
Two causes, both reproduced with new eval takes (10 added, 31 total):
- Loudness tremolo (9–12 dB swells with vibrato) tripped the energy-dip re-attack rule → same pitch
  chopped 2–3×. Fix: a dip must stand out (≥ 1.8× the run's median dip) and leave ≥ 93 ms pieces.
- Off-pitch starts corrected after 100–150 ms (flat, overshoot, slow settle) became a 16th + the note.
  Fix: a per-note attack phase in the Viterbi (≤ 116 ms, ±2 st, small per-frame cost) plus, in
  quantize, cheap absorption of a note `slurredIn` (no gap, no consonant dip) from a short start
  kept on the 8th grid. Known trade-off: an on-beat legato semitone 16th into its neighbour (Scotch
  snap) reads as an off-pitch start.
- Slow ±60¢ wander also skewed the tuning reference: smoothing window for tuning 8 → 11 frames.
Eval: new takes 143 extra notes → 0 (one onset a 16th late on the legato flat-start take, inherently
ambiguous); original 21 still exact; click-jitter numbers unchanged; 436 tests; decode 0.2 s per 68 s.

Round 2 (still splitting on real voice; wrong accidental — tritone instead of 5th — in C):
- Mid-note pitch dropouts (breathy/croaky moment, loudness kept) split every note: rejoin was ≤ 35 ms
  and vetoed by the onset head, which fires under vibrato. Now `mergeDropouts` lets the level decide:
  same-pitch gap ≤ 14 frames (160 ms) with < 6 dB level dip (±3 frames) is one note. Takes
  breathy_mid_60/110/140ms: every note split → exact; the "la-la" legato repeat (≈ 9 dB) still splits.
- Borderline out-of-key decodes (e.g. F♯ sung 40–60¢ flat of G in C) → `snapToKey`: an out-of-key
  note leaning ≥ 25¢ (relative to the take's own tuning) toward an in-key neighbour moves there.
- Dev tooling: "Save take (dev)" in the review footer downloads WAV + settings JSON;
  `pnpm eval:transcription --wav file.wav` prints raw events (cents, R/S flags) and the notation.
- Found, not fixed: `transposeKeyFifths` wraps keys enharmonically (6♯ + M2 → 4♭) while note
  spelling keeps letters, so transposed view mis-spells notes in 5–7-accidental keys.
Eval 36 takes: 0 pitch errors, 0 extra notes; jitter unchanged; 442 tests.
- Input independence: level rules are dB *differences* (ratios), so gain cancels (a −30 dB take
  measures identical dips). Room noise doesn't — it fills dips (la-la 8.7 → 7.8 dB at SNR 14) — so
  `voiceLevelDb` subtracts the take's noise floor (10th-percentile power, capped 12 dB under the
  loud level) before any rule. Dips now 8.7–8.8 dB clean / −30 dB / SNR 20 / SNR 14. New variant
  takes quiet30dB_/snr20_/snr14_ × 5: all exact. snr8_ (noise 8 dB under the voice) × 4: 2 errors
  (5 without subtraction) — likely the pitch model struggling at that SNR, kept as a stress row.

## Out of scope
Swapping the pitch tracker (YIN/pYIN/CREPE): Basic Pitch's contour is already ~3¢ accurate per frame
once calibrated; the errors were in how its output was decoded.

---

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
