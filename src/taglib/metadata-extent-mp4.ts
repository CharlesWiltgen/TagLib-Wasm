/**
 * MP4 moov extent (taglib-saq6 split).
 */

import { be32 } from "./metadata-extent-util.ts";

/**
 * End of MP4's `moov` atom, which holds every tag. Top-level atoms are a flat
 * list of [32-bit size][4-char type]. A "faststart" file puts moov before the
 * media data and is cheap to verify; when moov sits behind a multi-megabyte
 * mdat it cannot be reached from the header window at all, and splicing would
 * move it to an offset TagLib will not look at — so that answers undefined.
 */
export function mp4MoovEnd(
  bytes: Uint8Array,
  limit: number,
  start: number,
): number | undefined {
  let offset = start;
  const readable = Math.min(bytes.length, limit);
  while (offset + 8 <= readable) {
    const size = be32(bytes, offset);
    const type = String.fromCodePoint(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    // size 0 runs to end of file and size < 8 is malformed; either way the walk
    // cannot advance, and a loop that cannot advance must not spin.
    if (size < 8) return undefined;
    if (type === "moov") return offset + size;
    offset += size;
  }
  return undefined;
}
