/**
 * ID3v2 extent (taglib-saq6 split).
 */

import { startsWith } from "./metadata-extent-util.ts";

/**
 * End of the ID3v2 tags at offset 0, or undefined when there is none. Some
 * files start with several, and all of them are read
 * (src/capi/taglib_later_id3v2.h).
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
  let end: number | undefined;
  let at = 0;
  while (startsWith(bytes, "ID3", at) && bytes.length >= at + 10) {
    const size =
      (bytes[at + 6] << 21) |
      (bytes[at + 7] << 14) |
      (bytes[at + 8] << 7) |
      bytes[at + 9];
    const hasFooter = (bytes[at + 5] & 0x10) !== 0;
    at += 10 + size + (hasFooter ? 10 : 0);
    end = at;
  }
  return end;
}
