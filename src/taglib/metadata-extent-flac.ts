/**
 * FLAC metadata-chain extent (taglib-saq6 split).
 */

import { id3v2End } from "./metadata-extent-id3.ts";
import { startsWith } from "./metadata-extent-util.ts";

const PICTURE = 6;
const SIZE_16_MB = 0x1000000;

/**
 * Whether the picture block at `at` can be larger than the 24 bits of its header, `stated`, say.
 * Then only a search for the audio shows its size, which src/capi/taglib_flac_save.h
 * (FlacBlockSearch) does. `size` is the size of the file, of which `bytes` are the first.
 */
function canBeLarger(
  bytes: Uint8Array,
  at: number,
  stated: number,
  size: number,
): boolean {
  if (at + stated + SIZE_16_MB > size) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The MIME type stands behind the picture type, the image behind four numbers.
  let end = 4;
  for (const between of [0, 0, 16]) {
    end += between + 4;
    if (at + end > bytes.length) return bytes.length < size;
    end += view.getUint32(at + end - 4);
  }
  return end > stated && end % SIZE_16_MB === stated;
}

/**
 * End of FLAC's metadata block chain. Each block is a four-byte header (last-block flag, type,
 * 24-bit length) followed by its payload, so the chain can be walked without reading any
 * payload but the lengths in a picture. Undefined where a picture can be larger than its
 * header says, as a guess would take a part of the image or of the audio for something else.
 */
export function flacEnd(
  bytes: Uint8Array,
  limit: number,
  start: number,
  size = Infinity,
): number | undefined {
  let offset = start + 4; // past "fLaC"
  for (;;) {
    if (offset + 4 > bytes.length) return undefined;
    const isLast = (bytes[offset] & 0x80) !== 0;
    const type = bytes[offset] & 0x7f;
    const length =
      (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
    offset += 4;
    if (type === PICTURE && canBeLarger(bytes, offset, length, size)) {
      return undefined;
    }
    offset += length;
    // Already past the window: the answer cannot change, so stop walking rather
    // than demand bytes the caller may not have read.
    if (isLast || offset > limit) return offset;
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
 *
 * It is also undefined where a picture can be larger than its header says (flacEnd).
 */
export function flacAudioStart(bytes: Uint8Array): number | undefined {
  const at = flacMarkerOffset(bytes);
  if (at === undefined) return undefined;
  return flacEnd(bytes, bytes.length, at, bytes.length);
}
