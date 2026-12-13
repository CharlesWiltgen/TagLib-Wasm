/**
 * @fileoverview Is a file's metadata provably contained in its first N bytes?
 *
 * Partial loading (`TagLib.open(path, { partial: true })`) hands TagLib the
 * file's first `maxHeaderSize` bytes concatenated with its last `maxFooterSize`
 * bytes, discarding the middle. That is only sound when the metadata lives
 * entirely inside the header window: otherwise the tag is cut mid-structure and
 * unrelated footer bytes are spliced onto the cut, so TagLib parses whatever
 * lands there. Measured on a real library, 18 of 40 large MP3s read back
 * DIFFERENT metadata that way, and before taglib-f5hp the malformed image also
 * tripped a double free that trapped the whole Wasm module (taglib-f5hp).
 *
 * So the decision is made before splicing, and the rule is deliberately
 * asymmetric: return true ONLY when the metadata is provably contained. Anything
 * unrecognised, malformed, or unbounded answers false, which costs a full read
 * and never costs correctness.
 *
 * The container walkers live in metadata-extent-{id3,flac,mpeg,ogg,mp4}.ts
 * (taglib-saq6 split); this module dispatches over them. They are re-exported
 * because the media checksum walks the same containers to find a file's
 * encoded-audio payload. One walker per container: a second copy of these rules
 * could silently disagree with the one that decides whether a splice is safe.
 */

import { id3v2End } from "./metadata-extent-id3.ts";
import { flacEnd } from "./metadata-extent-flac.ts";
import { isMpegFrameSync } from "./metadata-extent-mpeg.ts";
import { mp4MoovEnd } from "./metadata-extent-mp4.ts";
import { oggMetadataEnd } from "./metadata-extent-ogg.ts";
import { startsWith } from "./metadata-extent-util.ts";

export { id3v2End };
export { flacAudioStart, flacMarkerOffset } from "./metadata-extent-flac.ts";
export { mpegFrameLength } from "./metadata-extent-mpeg.ts";

/**
 * End of whatever container begins at `at`, or null when nothing recognisable
 * is there. Separated from the dispatch so an ID3v2 tag can be walked PAST and
 * the container behind it probed in turn.
 */
function containerEnd(
  bytes: Uint8Array,
  at: number,
  limit: number,
): number | undefined | null {
  // `startsWith` answers false both when the magic differs and when the buffer
  // is too short to hold it. Reporting the second as null ("nothing here") let
  // an ID3v2 tag ending within a few bytes of the window vouch for a container
  // nobody looked at — the very hole this chaining was added to close.
  //
  // Whether running out of buffer means "nothing follows" or "cannot see"
  // depends on what the buffer IS. Callers pass min(limit, fileSize), so a
  // buffer shorter than `limit` is the whole file and the tag really is the end
  // of it; a buffer at least `limit` long is a window, and anything past its
  // end lies outside what we are vouching for.
  if (at >= bytes.length) return bytes.length < limit ? null : undefined;
  if (at + 8 > bytes.length) return undefined;
  if (startsWith(bytes, "fLaC", at)) return flacEnd(bytes, limit, at);
  if (startsWith(bytes, "ftyp", at + 4)) return mp4MoovEnd(bytes, limit, at);
  if (startsWith(bytes, "OggS", at)) return oggMetadataEnd(bytes, limit, at);
  return null;
}

/**
 * Metadata extent when an ID3v2 tag starts the buffer, or undefined when the
 * tag's own extent (or the container behind it) cannot be proven.
 */
function id3MetadataEnd(header: Uint8Array, limit: number): number | undefined {
  const tagEnd = id3v2End(header);
  if (tagEnd === undefined) return undefined;
  // An ID3v2 tag may PRECEDE another container's own metadata — TagLib
  // supports exactly that for FLAC (flacfile.cpp:90). Judging by the ID3v2
  // extent alone would authorise a splice straight through the Xiph comment,
  // and a 37-byte prefix was measured flipping the verdict on a 2 MB FLAC.
  if (tagEnd > limit) return tagEnd;
  const behind = containerEnd(header, tagEnd, limit);
  if (behind === undefined) return undefined;
  return behind ?? tagEnd;
}

/** Metadata extent for a non-ID3v2 header, or undefined when unprovable. */
function headerMetadataEnd(
  header: Uint8Array,
  limit: number,
): number | undefined {
  if (startsWith(header, "ID3")) return id3MetadataEnd(header, limit);
  const container = containerEnd(header, 0, limit);
  if (container !== null) return container;
  // No ID3v2 and no container: an MPEG frame here means the header window
  // holds no metadata at all, so nothing in it can be truncated.
  return isMpegFrameSync(header) ? 0 : undefined;
}

/**
 * True only when the metadata of `header` provably ends within `limit` bytes.
 *
 * `header` is the start of the file and may be shorter than `limit`; anything
 * this cannot prove — an unknown container, a truncated header, a malformed
 * size — answers false so the caller reads the whole file.
 *
 * NOTE this judges the HEADER window only. Trailer metadata (ID3v1, APE) is the
 * caller's business — see trailerFitsInFooter.
 */
export function metadataFitsInHeader(
  header: Uint8Array,
  limit: number,
): boolean {
  const end = headerMetadataEnd(header, limit);
  // Every probe reports an extent it did not necessarily SEE — it reads only
  // structural fields. Refusing to vouch for bytes outside the buffer keeps the
  // "provable" contract honest, and stops a future short-read optimisation from
  // silently reopening this whole defect class.
  if (end === undefined || end > header.length) return false;
  return end <= limit;
}

/**
 * True only when a partial load can be saved back in place: the container's
 * metadata lives wholly in the editable windows and its writer never has to
 * reach through the opaque middle.
 *
 * Native FLAC keeps its metadata chain at the start and ID3/APE trailers at
 * the end, and MPEG keeps ID3v2 at the start plus ID3v1/APE at the end, so both
 * are editable from the windows alone. MP4 offset repair and Ogg page
 * renumbering can cross the gap (mp4qtchapterlist.cpp:1378-1435,
 * oggfile.cpp:355-405); those formats fall back to a full load rather than a
 * speculative partial writer. Reuses the same container walker as the splice
 * gate so the two decisions cannot disagree.
 */
export function partialSaveEligible(
  header: Uint8Array,
  limit: number,
): boolean {
  let at = 0;
  if (startsWith(header, "ID3")) {
    const tagEnd = id3v2End(header);
    if (tagEnd === undefined) return false;
    at = tagEnd;
  }
  if (at >= header.length) return false;
  const end = containerEnd(header, at, limit);
  if (end === null) return isMpegFrameSync(header.subarray(at));
  return startsWith(header, "fLaC", at) && end !== undefined;
}

/** APE tag size at `at`, or undefined when no APE footer starts there. */
function apeFooterSize(tail: Uint8Array, at: number): number | undefined {
  if (at < 0 || !startsWith(tail, "APETAGEX", at)) return undefined;
  // Bytes 12..16 of the footer: tag size in little-endian, covering the footer
  // and all items but not the optional 32-byte header.
  return (
    (tail[at + 12] |
      (tail[at + 13] << 8) |
      (tail[at + 14] << 16) |
      (tail[at + 15] << 24)) >>>
    0
  );
}

/**
 * True when a file's TRAILER metadata provably fits in the last `footerSize`
 * bytes, given `tail` — the end of the file, at least that long.
 *
 * Partial loading keeps the file's last `footerSize` bytes, so ID3v1 (always
 * exactly 128 bytes) is safe by construction. APEv2 is not: it is unbounded
 * because it can carry cover art, and an APE tag larger than the footer window
 * is spliced so that TagLib computes its start inside the header window's audio
 * and reads nothing. Measured: a 410 KB APE tag lost EVERY tag value silently,
 * while a 41 KB one round-tripped.
 */
export function trailerFitsInFooter(
  tail: Uint8Array,
  footerSize: number,
): boolean {
  // The APE footer is the last 32 bytes of the tag, which sits either at the
  // very end or just before an ID3v1 block.
  // Refuse to vouch for bytes not supplied, mirroring the header side's guard.
  if (tail.length < Math.min(footerSize, 32)) return false;
  for (const offsetFromEnd of [32, 32 + 128]) {
    const size = apeFooterSize(tail, tail.length - offsetFromEnd);
    if (size === undefined) continue;
    // At the second position the tag is followed by a 128-byte ID3v1 block, so
    // it ends that much earlier and needs that much more of the window. Omitting
    // this left a 96-byte band where an APE tag was spliced and read as audio.
    const trailing = offsetFromEnd === 32 ? 0 : 128;
    if (size + 32 + trailing > footerSize) return false;
  }
  return true;
}
