/**
 * Deterministic text measurement for VexFlow under jsdom.
 *
 * VexFlow 5 sizes every glyph (noteheads, clefs, accidentals) by measuring text on a 2D canvas.
 * jsdom has no canvas, so without this every glyph measures 0 wide and layout tests exercise a
 * degenerate case. The fake width scales with the font size and string length — not real metrics,
 * but stable and non-zero, which is what snapshot and layout tests need.
 */
export function installFakeCanvas(): void {
  const proto = HTMLCanvasElement.prototype as unknown as { getContext: () => unknown }
  proto.getContext = function getContext() {
    return {
      font: '30pt Bravura',
      measureText(this: { font: string }, text: string) {
        const size = Number(/([\d.]+)(pt|px)/.exec(this.font)?.[1] ?? 30)
        const width = [...text].length * size * 0.5
        return { width, actualBoundingBoxAscent: size * 0.4, actualBoundingBoxDescent: size * 0.1 }
      },
    }
  }
}
