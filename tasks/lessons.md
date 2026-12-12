# Lessons

## StaffCanvas keydown handler: register-once effect → use refs for live props
The window `keydown` handler in `src/components/editor/StaffCanvas.tsx` is registered in a
`useEffect(..., [])` that runs once. Any prop/state it reads **directly** is captured from the
first render and goes stale (e.g. `measures` is empty at mount). Symptom: `isMeasureFull` read
the stale empty measure, so `full` was always `false` and the cursor parked on a dead end slot
in already-full bars ("dead gap, only going forward").

Fix pattern (already used for `layout`, `hoverInfo`, `keyboardCursor`, `placeAt`): mirror the
prop into a ref updated every render (`const fooRef = useRef(foo); fooRef.current = foo`) and
read `fooRef.current` inside the handler. Added `measuresRef` / `timeSigRef` for this.

When adding logic to that handler, never reference `measures`, `timeSig`, or other props
directly — always go through a `*.current` ref.

## Verification gaps (2026-07-17)

- **`npx tsc --noEmit` is a no-op in this repo.** Root `tsconfig.json` is a solution file (`"files": []`
  + project references), so it type-checks nothing and always exits 0. Use `npx tsc -b` (or `npm run build`).
  I reported "typecheck clean" several times on code that did not compile.
- **Assert the effect, not the attempt.** My E2E checked that the AI *emitted* a placeNote into a new part
  and that the track *appeared* — both passed while the note was silently dropped. A test must assert the
  note actually landed (count noteheads after approve), or it green-lights the bug it was written for.
- **Reducers must be pure.** `crypto.randomUUID()` inside `scoreReducer` broke the staged-action pipeline,
  which replays each action 3× (agent loop working copy → review preview → approve dispatch). Any id the
  model is handed must survive all three. Creating actions now carry a `seed`; ids derive from it.

## Package manager + toolchain (2026-09-05)

- **This repo is pnpm, not npm.** `node_modules` is a pnpm store (`node_modules/.pnpm/`), and
  `npm install <pkg>` crashes on it with `Cannot read properties of null (reading 'matches')` from
  arborist. Use `pnpm add` / `pnpm add -D`. (`npm run build` / `npm test` are fine — those just run
  scripts.)
- **Pin jsdom to 25 on Node 20.** jsdom 30 pulls undici 8, which calls
  `webidl.util.markAsUncloneable` — a Node ≥22 API — so every vitest jsdom worker fails to start
  with a confusing pool error. jsdom 25 works.
- **Prop spreading is not automatic.** Adding `data-print-hide` to `<PartsSidebar>` silently did
  nothing: the component destructures its known props and never spreads the rest. For components
  you don't own the internals of, wrap in `<div data-print-hide className="contents">` —
  `display: contents` carries the marker without disturbing the flex layout.
- **`react-hooks/set-state-in-effect` is enforced.** To reset state when a prop changes, adjust
  state during render against a `prev` state value, not in a `useEffect`. To sync a ref, use
  `useEffect(() => { ref.current = x }, [x])` — assigning during render trips `react-hooks/refs`.
  (`ScoreEditor.tsx` predates the rule and has 19 baseline errors; don't add more.)

## Page mode + child state feedback loops (2026-09-06)
- **Symptom:** rubber-band select in page view → "Maximum update depth exceeded" (stack pointed at a radix `<span>`, which was a red herring — it was just the toolbar re-rendering in the loop).
- **Cause:** page mode re-derives per-system slices (`sliceStaffSpec`) during render, so every parent re-render handed the canvases new `measures` arrays → new `layout` → the canvas's selection-contribution effect re-fired → `setSelectedNoteIds(new Set)` on the parent → loop.
- **Rules:** (1) any child→parent state callback driven by an effect must bail when the value is unchanged (compare by content — a freshly built Set/array is never reference-equal); (2) props derived per render (slices, spreads like `{...part, measures}`) must be memoized before they feed an effect dependency list.
- **Second bug found the same way:** contributions keyed by `partId` collided when page mode renders the same part once per system — later (empty) pages clobbered the dragged page's hits. Any per-canvas registry key must include the system index.

## Window drag listeners: attach in the handler, not an effect (2026-12-11)
- A drag that starts with `setState` and registers window `mousemove`/`mouseup` in a `useEffect` misses
  a fast press-drag-release: the release lands before React commits and the effect runs. Attach the
  listeners synchronously in the mousedown path (see `useAnnotationPlacingDrag`), detach on release.

## VexFlow note-start offset is never 0 (2026-12-11)
- Every stave has a decor spec and `getNoteStartX()` includes stave padding, so "bar opens with a
  clef/signature" must be `offset > probeNoteStartOffset({})`, not `offset > 0`.
