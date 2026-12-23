/**
 * ID3v2 extent (taglib-saq6 split).
 */

import { isMpegFrameSync, mpegFrameLength } from "./metadata-extent-mpeg.ts";
import { startsWith } from "./metadata-extent-util.ts";

const CONTENT_MARKS = [
  "ID3",
  "fLaC",
  "TTA1",
  "OggS",
  "MAC ",
  "MPCK",
  "MP+",
  "wvpk",
  "RIFF",
  "FORM",
  "TAG",
  "APETAGEX",
] as const;

/** How many bytes behind a tag's frames `footerAt` asks for to find a mark. */
const BEHIND_FRAMES = 20;

function markStarts(bytes: Uint8Array, at: number): boolean {
  return CONTENT_MARKS.some((mark) => startsWith(bytes, mark, at));
}

function contentStarts(bytes: Uint8Array, at: number): boolean {
  if (markStarts(bytes, at)) return true;
  const second = bytes[at + 1];
  return bytes[at] === 0xff && second !== 0xff && (second & 0xe0) === 0xe0;
}

/**
 * Whether the footer that the header at `head` flags is at `at`. The rule, and why
 * it is needed, is footer_follows in src/capi/taglib_id3v2_layout.h: this decides
 * how much of a file is loaded, before any C++ code has it. The test "whatever
 * stands for the flagged footer" (tests/id3v2-several-tags.test.ts) holds the two
 * together. Where the bytes end too soon to tell, the footer counts: the larger
 * extent is the one that loads the whole file.
 */
function footerAt(bytes: Uint8Array, head: number, at: number): boolean {
  if (startsWith(bytes, "3DI", at)) return true;
  const next = at + 10;
  const isCopy = bytes
    .subarray(head, head + 10)
    .every((byte, i) => byte === bytes[at + i]);
  if (isCopy) return contentStarts(bytes, next);
  const known = (from: number) =>
    markStarts(bytes, from) || isMpegFrameSync(bytes, from);
  if (known(at)) return false;
  const frameIsCut = (from: number) => {
    const frame = mpegFrameLength(bytes, from);
    return frame > 0 && bytes.length < from + frame + 4;
  };
  const isCut =
    bytes.length < at + BEHIND_FRAMES || frameIsCut(at) || frameIsCut(next);
  return isCut || known(next);
}

/**
 * End of the ID3v2 tags at offset 0, or undefined when there is none. Some
 * files start with several, and all of them are read
 * (src/capi/taglib_later_id3v2.h).
 *
 * The size field is "syncsafe": seven bits per byte, so the high bit can never
 * produce a false frame sync. A footer adds ten bytes that the size does not
 * cover.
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
    const flagsFooter = (bytes[at + 5] & 0x10) !== 0;
    const head = at;
    at += 10 + size;
    if (flagsFooter && footerAt(bytes, head, at)) at += 10;
    end = at;
  }
  return end;
}
