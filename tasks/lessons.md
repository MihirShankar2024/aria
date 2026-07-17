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
