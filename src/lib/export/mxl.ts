/**
 * Compressed MusicXML (`.mxl`) — a zip container holding the score plus a manifest pointing at it.
 *
 * The layout is fixed by the MusicXML spec:
 *
 *   mimetype                     (STORED, uncompressed, and FIRST — readers sniff it at a fixed offset)
 *   META-INF/container.xml       (names the root score file)
 *   score.xml                    (the MusicXML itself)
 *
 * `.mxl` is what MuseScore and Sibelius hand out by default, largely because a full orchestral score
 * compresses to a fraction of its XML size.
 */
import { zipSync, strToU8 } from 'fflate'
import type { Score } from '../../types/score'
import { scoreToMusicXML } from '../musicxml/serializer'

export const MXL_MIME = 'application/vnd.recordare.musicxml'
export const MXL_EXT = 'mxl'

const MIMETYPE = 'application/vnd.recordare.musicxml'
const SCORE_ENTRY = 'score.xml'

const CONTAINER_XML = `<?xml version="1.0" encoding="UTF-8"?>
<container><rootfiles><rootfile full-path="${SCORE_ENTRY}" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>`

export function scoreToMxl(score: Score): Uint8Array {
  return zipSync({
    // level 0 = stored. The mimetype entry must not be compressed.
    mimetype: [strToU8(MIMETYPE), { level: 0 }],
    'META-INF/container.xml': strToU8(CONTAINER_XML),
    [SCORE_ENTRY]: strToU8(scoreToMusicXML(score)),
  })
}
