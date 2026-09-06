# Bravura

`Bravura.woff2` is the reference [SMuFL](https://w3c.github.io/smufl/) music font by Steinberg
(Daniel Spreadbury), version 1.392, redistributed from the `vexflow-fonts` npm package.

Licensed under the **SIL Open Font License 1.1**, which permits redistribution and web embedding.
See <https://github.com/steinbergmedia/bravura>.

## Why it is vendored

VexFlow draws staves, noteheads and clefs as embedded SVG `<path>` outlines, so notation itself does
not need a font. The **annotation layer** is different: dynamics, ornaments and hairpin labels are
real text nodes styled `font-family: Bravura` (see `src/components/editor/AnnotationsLayer.tsx`).
Without this `@font-face` those fall back to a serif face and render as wrong glyphs or tofu on any
machine that does not happen to have Bravura installed locally — including every PDF export.
