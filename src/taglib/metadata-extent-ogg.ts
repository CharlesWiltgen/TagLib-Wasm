/**
 * Ogg metadata extent (taglib-saq6 split).
 */

import { startsWith } from "./metadata-extent-util.ts";

/**
 * End of the Ogg page in which the comment header packet completes. Ogg carries
 * metadata in the second packet of the stream (the first being the codec
 * identification header), and a page's segment table ends a packet at the first
 * segment shorter than 255 — so the walk needs only page headers, never payload.
 */
export function oggMetadataEnd(
  bytes: Uint8Array,
  limit: number,
  start: number,
): number | undefined {
  let offset = start;
  let packetsCompleted = 0;
  let first = true;
  for (;;) {
    if (offset + 27 > bytes.length || !startsWith(bytes, "OggS", offset)) {
      return undefined;
    }
    const segmentCount = bytes[offset + 26];
    const tableStart = offset + 27;
    if (tableStart + segmentCount > bytes.length) return undefined;
    let payload = 0;
    for (let i = 0; i < segmentCount; i++) {
      const segment = bytes[tableStart + i];
      payload += segment;
      if (segment < 255) packetsCompleted++;
    }
    // "packet 2 is the comment header" holds for Vorbis, Opus and Speex by
    // spec, but NOT for FLAC-in-Ogg: Ogg::FLAC::File::scan() takes the comment
    // from wherever block type 4 appears in the chain, which libFLAC happens to
    // put second and nothing requires to be. Decline rather than guess.
    if (first) {
      const payloadStart = tableStart + segmentCount;
      if (payloadStart + 5 > bytes.length) return undefined;
      if (
        bytes[payloadStart] === 0x7f &&
        startsWith(bytes, "FLAC", payloadStart + 1)
      ) {
        return undefined;
      }
      first = false;
    }
    offset = tableStart + segmentCount + payload;
    // Through the comment header: everything TagLib reads as metadata is behind
    // us. Also stop once past the window, where the answer can no longer change.
    if (packetsCompleted >= 2 || offset > limit) return offset;
  }
}
