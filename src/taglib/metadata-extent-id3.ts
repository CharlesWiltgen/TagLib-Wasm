/**
 * ID3v2 extent (taglib-saq6 split).
 */

import { startsWith } from "./metadata-extent-util.ts";

/**
 * End of an ID3v2 tag at offset 0, or undefined when there is none.
 *
 * The size field is "syncsafe": seven bits per byte, so the high bit can never
 * produce a false frame sync. A footer, when the flags say there is one, adds
 * ten bytes that the size does not cover.
 *
 * The `ID3` magic check is part of the contract, not a convenience: the size
 * arithmetic reads a number out of any ten bytes, so a tagless buffer would
 * otherwise report 22.8 million as the end of a tag it does not have. Callers
 * that have already established the magic pay one comparison for it; callers
 * that have not (the media checksum walks) need it.
 */
export function id3v2End(bytes: Uint8Array): number | undefined {
  if (!startsWith(bytes, "ID3") || bytes.length < 10) return undefined;
  const size = (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
  const hasFooter = (bytes[5] & 0x10) !== 0;
  return 10 + size + (hasFooter ? 10 : 0);
}
