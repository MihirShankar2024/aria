// @vitest-environment jsdom
/**
 * Characterization test for the EDITOR's staff drawing.
 *
 * `renderStaff` / `renderGrandStaff` are what the editor canvases draw. The print engraver shares
 * their drawing core, and any refactor of that core must leave the editor's output byte-identical —
 * this snapshot is what proves it. If it changes, the editor's look changed: that needs a deliberate
 * decision, not a snapshot update.
 */
import { describe, it, expect } from 'vitest'
import { renderStaff, renderGrandStaff, buildSystemLayout } from './renderer'
import { buildExportFixture } from '../export/__fixtures__/score'
import { installFakeCanvas } from '../../test/fakeCanvas'

installFakeCanvas()

/**
 * VexFlow numbers elements from a process-wide counter (`vf-auto123`), so ids shift with creation
 * order and with whatever ran earlier in the file. They carry no visual meaning — strip them so the
 * snapshot compares only what is drawn.
 */
const drawn = (el: HTMLElement) => el.innerHTML.replace(/vf-auto\d+/g, 'vf-auto')

/**
 * Layout geometry as it stood when this snapshot was taken. `onset` and `headCx` were added to
 * NoteGeometry later (for beat-anchored marks); they are new data, not a change to existing
 * geometry, so they are left out — everything else must match exactly.
 */
const geometry = (layout: unknown) => JSON.stringify(layout, (k, v) => (k === 'onset' || k === 'headCx' ? undefined : v))

describe('editor staff rendering (characterization)', () => {
  const score = buildExportFixture()
  const tpt = score.parts.find(p => p.id === 'tpt')!
  const treble = score.parts.find(p => p.clef === 'treble' && p.grandStaffPartnerId)!
  const bass = score.parts.find(p => p.id === treble.grandStaffPartnerId)!

  it('renderStaff output is unchanged', () => {
    const container = document.createElement('div')
    const layout = renderStaff({
      container,
      measures: tpt.measures,
      timeSig: score.globalTimeSig,
      keySig: score.globalKeySig,
      clef: tpt.clef,
      ties: tpt.ties,
      initialTempo: score.tempo,
      tempoChanges: score.tempoChanges,
    })
    expect(drawn(container)).toMatchSnapshot('svg')
    expect(geometry(layout)).toMatchSnapshot('layout')
  })

  it('renderStaff with a shared system layout is unchanged', () => {
    const sys = buildSystemLayout([
      { measures: tpt.measures, keySig: score.globalKeySig, timeSig: score.globalTimeSig, clef: 'treble' },
      { measures: bass.measures, keySig: score.globalKeySig, timeSig: score.globalTimeSig, clef: 'bass' },
    ])
    const container = document.createElement('div')
    const layout = renderStaff({
      container,
      measures: tpt.measures,
      timeSig: score.globalTimeSig,
      keySig: score.globalKeySig,
      ties: tpt.ties,
      systemLayout: sys,
      previewIds: new Set(['n2']),
    })
    expect(drawn(container)).toMatchSnapshot('svg')
    expect(geometry(layout)).toMatchSnapshot('layout')
  })

  it('renderGrandStaff output is unchanged', () => {
    const container = document.createElement('div')
    const layout = renderGrandStaff({
      container,
      trebleMeasures: treble.measures,
      bassMeasures: bass.measures,
      timeSig: score.globalTimeSig,
      keySig: score.globalKeySig,
      trebleTies: treble.ties,
      bassTies: bass.ties,
      initialTempo: score.tempo,
      tempoChanges: score.tempoChanges,
    })
    expect(drawn(container)).toMatchSnapshot('svg')
    expect(geometry(layout)).toMatchSnapshot('layout')
  })
})
