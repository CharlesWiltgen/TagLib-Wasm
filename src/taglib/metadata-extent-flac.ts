/**
 * FLAC metadata-chain extent (taglib-saq6 split).
 */

import { id3v2End } from "./metadata-extent-id3.ts";
import { startsWith } from "./metadata-extent-util.ts";

const PICTURE = 6;

/**
 * Length of the picture block at `at` by the lengths in it, if its header can have the last
 * 24 bits of it (src/capi/taglib_flac_save.h, flac_chain); otherwise what the header states.
 * Undefined when the lengths are not in `bytes`.
 */
function pictureLength(
  bytes: Uint8Array,
  at: number,
  stated: number,
): number | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The MIME type stands behind the picture type, the image behind four numbers.
  let end = 4;
  for (const between of [0, 0, 16]) {
    end += between + 4;
    if (at + end > bytes.length) return undefined;
    end += view.getUint32(at + end - 4);
  }
  return end > stated && end % 0x1000000 === stated ? end : stated;
}

/**
 * End of FLAC's metadata block chain, by the sizes in the block headers or by the lengths in
 * the pictures, and whether these can differ. Each block is a four-byte header (last-block
 * flag, type, 24-bit length) followed by its payload, so the chain can be walked without
 * reading any payload but the lengths in a picture.
 */
function chainEnd(
  bytes: Uint8Array,
  limit: number,
  start: number,
  byPictures: boolean,
): { end?: number; isUnclear: boolean } {
  let offset = start + 4; // past "fLaC"
  let isUnclear = false;
  for (;;) {
    if (offset + 4 > bytes.length) return { isUnclear };
    const isLast = (bytes[offset] & 0x80) !== 0;
    const type = bytes[offset] & 0x7f;
    let length =
      (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
    offset += 4;
    if (type === PICTURE) {
      const own = pictureLength(bytes, offset, length);
      isUnclear ||= own !== length;
      if (byPictures) length = own ?? length;
    }
    offset += length;
    // Already past the window: the answer cannot change, so stop walking rather
    // than demand bytes the caller may not have read.
    if (isLast || offset > limit) return { end: offset, isUnclear };
  }
}

/**
 * End of FLAC's metadata block chain in the first bytes of a file, or undefined when they do
 * not prove it: only the audio shows whether the length in a picture is right.
 */
export function flacEnd(
  bytes: Uint8Array,
  limit: number,
  start: number,
): number | undefined {
  const { end, isUnclear } = chainEnd(bytes, limit, start, false);
  return isUnclear ? undefined : end;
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
 *
 * Where the lengths in a picture give another end, the one with audio behind it is right.
 * If that is so for both or neither, the answer is undefined; a save of such a file is refused.
 */
export function flacAudioStart(bytes: Uint8Array): number | undefined {
  const at = flacMarkerOffset(bytes);
  if (at === undefined) return undefined;
  const [headers, pictures] = [false, true].map((byPictures) =>
    chainEnd(bytes, bytes.length, at, byPictures),
  );
  if (headers.end === pictures.end) return headers.end;
  const isAudio = (end = bytes.length) =>
    bytes[end] === 0xff && (bytes[end + 1] & 0xfe) === 0xf8;
  if (isAudio(headers.end) === isAudio(pictures.end)) return undefined;
  return isAudio(pictures.end) ? pictures.end : headers.end;
}
