/**
 * FLAC metadata-chain extent (taglib-saq6 split).
 */

import { id3v2End } from "./metadata-extent-id3.ts";
import { startsWith } from "./metadata-extent-util.ts";

/**
 * End of FLAC's metadata block chain. Each block is a four-byte header (last-
 * block flag, type, 24-bit length) followed by its payload, so the chain can be
 * walked without reading any payload — which is what lets an oversized PICTURE
 * block be detected from a short prefix.
 */
export function flacEnd(
  bytes: Uint8Array,
  limit: number,
  start: number,
): number | undefined {
  let offset = start + 4; // past "fLaC"
  for (;;) {
    if (offset + 4 > bytes.length) return undefined;
    const isLast = (bytes[offset] & 0x80) !== 0;
    const length =
      (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
    offset += 4 + length;
    // Already past the window: the answer cannot change, so stop walking rather
    // than demand bytes the caller may not have read.
    if (offset > limit) return offset;
    if (isLast) return offset;
  }
}

/**
 * Offset of FLAC's `fLaC` stream marker — at 0, or just past a prepended ID3v2
 * tag (TagLib supports exactly that, flacfile.cpp:90) — or undefined when
 * neither is there. A caller that only wants STREAMINFO can seek straight to it
 * instead of walking the metadata-block chain.
 */
export function flacMarkerOffset(bytes: Uint8Array): number | undefined {
  const at = startsWith(bytes, "ID3") ? id3v2End(bytes) : 0;
  if (at === undefined) return undefined;
  return startsWith(bytes, "fLaC", at) ? at : undefined;
}

/**
 * Offset of FLAC's first audio byte: the end of the metadata-block chain, past
 * the optional ID3v2 tag.
 *
 * The chain is walked from block headers alone, so the result can exceed
 * `bytes.length` when a block's declared length reaches past the buffer — that
 * is the extent the chain implies, and the caller decides whether it holds
 * enough of the file to believe it. A buffer too short to hold the next block
 * header has no implied extent at all and answers undefined, as does one with
 * no `fLaC` marker.
 */
export function flacAudioStart(bytes: Uint8Array): number | undefined {
  const at = flacMarkerOffset(bytes);
  if (at === undefined) return undefined;
  return flacEnd(bytes, bytes.length, at);
}
