// tfjs 3.x (via @spotify/basic-pitch) evaluates `!window` in its WebGL polling path, which throws a
// ReferenceError in a worker where `window` doesn't exist. Declaring it as `undefined` makes that
// check fall back to plain `setTimeout`, while `typeof window === 'undefined'` checks elsewhere
// still see a non-window context. Must be imported BEFORE @spotify/basic-pitch.
if (!('window' in globalThis)) {
  Object.defineProperty(globalThis, 'window', { value: undefined, configurable: true, writable: true })
}

export {}
