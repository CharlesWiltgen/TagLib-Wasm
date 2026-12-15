/**
 * Ogg metadata extent (taglib-saq6 split).
 */

import { startsWith } from "./metadata-extent-util.ts";

/** First-page payload offset, or undefined when the page header is incomplete. */
function firstPagePayloadStart(
  bytes: Uint8Array,
  start: number,
): number | undefined {
  if (start + 27 > bytes.length || !startsWith(bytes, "OggS", start)) {
    return undefined;
  }
  const tableStart = start + 27;
  const segmentCount = bytes[start + 26];
  if (tableStart + segmentCount > bytes.length) return undefined;
  return tableStart + segmentCount;
}

/** Walk Ogg pages until `enough` packets have completed; returns page end. */
function walkOggPages(
  bytes: Uint8Array,
  start: number,
  enough: (packetsCompleted: number) => boolean,
  limit = bytes.length,
): number | undefined {
  let offset = start;
  let packetsCompleted = 0;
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
    offset = tableStart + segmentCount + payload;
    // Stop once past the window, where the answer can no longer change.
    if (enough(packetsCompleted) || offset > limit) return offset;
  }
}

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
  const payloadStart = firstPagePayloadStart(bytes, start);
  if (payloadStart === undefined) return undefined;
  // "packet 2 is the comment header" holds for Vorbis, Opus and Speex by
  // spec, but NOT for FLAC-in-Ogg: Ogg::FLAC::File::scan() takes the comment
  // from wherever block type 4 appears in the chain, which libFLAC happens to
  // put second and nothing requires to be. Decline rather than guess.
  if (
    payloadStart + 5 <= bytes.length &&
    bytes[payloadStart] === 0x7f &&
    startsWith(bytes, "FLAC", payloadStart + 1)
  ) {
    return undefined;
  }
  return walkOggPages(bytes, start, (completed) => completed >= 2, limit);
}

/**
 * True when the header window contains every packet the codec's properties
 * reader subtracts from the file length for its bitrate:
 * Vorbis reads packets 0..2, Opus and Speex read packets 0..1. An unknown or
 * FLAC-in-Ogg stream has no proven header-packet count, so decline.
 */
export function oggHeaderGeometryAvailable(
  bytes: Uint8Array,
  start: number,
): boolean {
  const payloadStart = firstPagePayloadStart(bytes, start);
  if (payloadStart === undefined || payloadStart + 8 > bytes.length) {
    return false;
  }
  const sig = bytes.subarray(payloadStart, payloadStart + 8);
  let required: number;
  if (sig[0] === 0x01 && startsWith(bytes, "vorbis", payloadStart + 1)) {
    required = 3;
  } else if (startsWith(bytes, "OpusHead", payloadStart)) {
    required = 2;
  } else if (startsWith(bytes, "Speex   ", payloadStart)) {
    required = 2;
  } else {
    return false;
  }
  const end = walkOggPages(bytes, start, (completed) => completed >= required);
  return end !== undefined && end <= bytes.length;
}

/**
 * True when the tail window ends with a complete Ogg page. Ogg properties find
 * the final page by searching backwards for its header; if the footer starts
 * inside that page, TagLib would find an earlier page and report a shorter
 * duration, so the producer must fall back to a full load.
 */
export function oggFooterComplete(tail: Uint8Array): boolean {
  if (tail.length < 28) return false;
  for (let offset = tail.length - 27; offset >= 0; offset--) {
    if (!startsWith(tail, "OggS", offset)) continue;
    if (tail[offset + 4] !== 0) continue; // Ogg page version must be 0
    const segmentCount = tail[offset + 26];
    if (segmentCount < 1) continue;
    const tableStart = offset + 27;
    if (tableStart + segmentCount > tail.length) continue;
    let payload = 0;
    for (let i = 0; i < segmentCount; i++) {
      payload += tail[tableStart + i];
    }
    if (tableStart + segmentCount + payload === tail.length) return true;
  }
  return false;
}
