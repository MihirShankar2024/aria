---
name: verify
description: How to build, run, and drive Aria (Vite/React music notation app) for end-to-end verification, including exercising the AI pipeline without an API key.
---

# Verifying Aria

## Build / launch
- **Typecheck with `npx tsc -b`, NOT `npx tsc --noEmit`.** The root `tsconfig.json` is a solution file
  (`"files": []` + references to tsconfig.app/node), so `--noEmit` against it checks nothing and exits 0
  no matter how broken the code is. `npm run build` (`tsc -b && vite build`) is the honest gate.
- `npm test` — vitest; `npm run build` — production build.
- Dev server: `npx vite --port <port>` (background). App at `http://localhost:<port>/`. No login.
- Note: `/api/claude` (the AI relay, `api/claude.ts`) is a serverless function and is NOT served by plain `vite` — AI calls 404 in dev unless mocked.

## Driving the UI headlessly
- Playwright browsers are cached at `~/Library/Caches/ms-playwright/` (no `playwright` in deps). Install `playwright-core` in a scratch dir and launch with `executablePath` pointing at the cached `Google Chrome for Testing` binary.
- Launch flag `--autoplay-policy=no-user-gesture-required` makes Tone.js playback work headlessly.
- Useful hooks: staff cards have `data-staff-card="single|grand"`; footer transport buttons have `title="Play"/"Stop"/"Back to start"` (Play becomes "Resume" while paused). Click a staff card at ~(420, 165) relative to place a note manually.

## Exercising the AI pipeline without an API key
Intercept `**/api/claude` with `page.route` and return a mock SSE body:
`data: {"type":"done","content":[...tool_use blocks...],"stop_reason":"tool_use","usage":{...},"model":"mock"}\n\n`
- The initial user message content is `Current score (JSON):\n<json>\n\nRequest: <prompt>` — parse it to get real `parts[].id` / `measures[].id` for tool inputs.
- First hop: return `tool_use` blocks (`placeNote`, `addPart`, `setTempo`, `removePart`, …, schemas in `src/lib/ai/tools.ts`; anchor is `{kind:'append'}`, pitch `{step,octave,accidental:null}`). Second hop (last message contains `tool_result`): return a text block with `stop_reason:'end_turn'`.
- This runs the real agent loop → executor → commands → reducer → review UI. A working example script: see git history of this feature or rebuild from the notes above.

## Gotchas
- The default score is one empty "Trumpet in Bb" part — playback of an empty score stops instantly, so place a note first when testing the transport.
- Measures missing beats get a pink tint on the staff — pre-existing behavior, not a bug.
