import { describe, it, expect } from 'vitest'
import { routeModel } from './router'

describe('routeModel', () => {
  it('routes plain edits to the fast path (Sonnet, no thinking)', () => {
    for (const p of [
      'add a C in bar 3',
      'make bar 2 louder',
      'delete the last note',
      'change the time signature to 3/4',
      'add a quarter rest',
      'tie these two notes',
    ]) {
      const r = routeModel(p)
      expect(r.model).toBe('claude-sonnet-4-6')
      expect(r.thinking.type).toBe('disabled')
      expect(r.deep).toBe(false)
    }
  })

  it('routes reasoning-heavy prompts to the deep path (Opus, adaptive)', () => {
    for (const p of [
      'compose a 4-bar melody',
      'harmonize this in four voices',
      'reharmonize the bridge',
      'check the voice leading',
      'analyze the harmony here',
      'why does bar 3 sound dissonant?',
      'add a perfect cadence',
      'modulate to the relative minor',
      'write a chord progression',
      'orchestrate this for strings',
      'make it sound fuller',
      'improve this passage',
      'fix the parallel fifths',
    ]) {
      const r = routeModel(p)
      expect(r.model).toBe('claude-opus-4-8')
      expect(r.thinking.type).toBe('adaptive')
      expect(r.deep).toBe(true)
    }
  })

  it('forceDeep overrides a fast classification', () => {
    const r = routeModel('add a C in bar 3', true)
    expect(r.model).toBe('claude-opus-4-8')
    expect(r.thinking.type).toBe('adaptive')
    expect(r.deep).toBe(true)
  })

  it('matches keywords case-insensitively and as substrings', () => {
    expect(routeModel('COMPOSE something').deep).toBe(true)
    expect(routeModel('reharmonization pass').deep).toBe(true)
  })
})
