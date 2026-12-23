/**
 * @fileoverview `mediaChecksum()`: a SHA-256 of a file's *encoded media
 * payload* — the bytes that are the audio, and not the tags around them — plus
 * FLAC's STREAMINFO digest passthrough.
 */

import { taglibError } from "../errors/base.ts";
import { unsupportedOperation } from "../errors/argument-error.ts";
import { flacStreamInfoMd5, mediaRanges } from "./media-ranges.ts";
import type { ByteRange } from "./media-ranges.ts";

/** A digest of the audio in a file, with what it covers and how it was made. */
export type MediaChecksum =
  | {
      source: "audio-payload" | "file";
      algorithm: "sha256";
      hex: string;
      bytesHashed: number;
    }
  | {
      source: "flac-streaminfo-md5";
      algorithm: "md5";
      hex: string;
      bytesHashed: 16;
    };

export interface MediaChecksumOptions {
  basis?: "encoded" | "pcm";
}

/** The literal a checksum's `source` field carries, so a consumer can hold one
 * without restating the values. */
export type ChecksumSource = MediaChecksum["source"];

/** The algorithm any returned checksum can carry — narrowed by `source`. */
export type ChecksumAlgorithm = MediaChecksum["algorithm"];

/** The open file, as the module that owns its bytes gives it (persistence.ts). */
interface OpenFileBytes {
  whole(): Uint8Array | Promise<Uint8Array>;
  /** At least the first `size` bytes, or all that there are. */
  start(size: number): Uint8Array;
}

/** What is read for `basis: "pcm"`: STREAMINFO is a FLAC file's first metadata block, so
 * nothing else is needed, unless the tag in front of it is larger than this. */
const STREAMINFO_WINDOW = 65536;

/** Web Crypto has no streaming digest, so the payload is materialized once —
 * bounded by the payload the caller asked us to hash. The return is annotated
 * because digest() takes a `BufferSource` and a bare `Uint8Array` widens to
 * ArrayBufferLike (shared buffers are not a BufferSource). */
function joinRanges(
  bytes: Uint8Array,
  ranges: ByteRange[],
): Uint8Array<ArrayBuffer> {
  const total = ranges.reduce((n, r) => n + r.length, 0);
  const overrun = ranges.find((r) => r.offset + r.length > bytes.length);
  // Two bounds, one guard: the walked total can exceed the buffer, and a single
  // range can run past its end while the total still fits — `subarray` clamps
  // that one silently, which would hash zero padding and count it in
  // `bytesHashed` on a value labelled source: "audio-payload". Every walk
  // validates before returning its ranges, so no walk reachable today can trip
  // this, which is also why no test covers it (that would take a test-only
  // export); it exists so a walk added later fails loudly here instead of
  // hashing padding.
  if (overrun || total > bytes.length) {
    throw taglibError(
      "INTERNAL",
      `A range walk overran the buffer (${
        overrun ? `range ${overrun.offset}+${overrun.length}` : `${total} bytes`
      } past the ${bytes.length}-byte buffer)`,
      {},
    );
  }
  // One range is already a contiguous view of the buffer — the whole-file
  // fallback, every single-`mdat` MP4, and MP3/FLAC/WAV, which walk one range —
  // so it is hashed where it lies instead of copying the file a second time.
  // The overrun guard above must stay in front of this: `subarray` clamps a
  // range past the end silently, which is exactly what that guard refuses.
  if (ranges.length === 1) {
    const only = ranges[0];
    // The view is used only when its buffer really is an `ArrayBuffer`: Web
    // Crypto takes a `BufferSource`, and a view on a shared buffer is not one
    // (`crypto.subtle.digest` throws "Argument 1 is a view on a
    // SharedArrayBuffer"). A caller can open a file from its own bytes, and
    // those bytes may sit on a `SharedArrayBuffer` the handle stores verbatim —
    // so this is a runtime test, not the cast it once was.
    const view = bytes.subarray(only.offset, only.offset + only.length);
    return view.buffer instanceof ArrayBuffer
      ? (view as Uint8Array<ArrayBuffer>)
      : new Uint8Array(view);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const r of ranges) {
    out.set(bytes.subarray(r.offset, r.offset + r.length), at);
    at += r.length;
  }
  return out;
}

/**
 * `flacStreamInfoMd5`, not `walkFlac`: the digest wants the marker and the first block,
 * while the walk ends the stream at the metadata chain's implied end, which a cover
 * picture puts behind the bytes in hand. No digest means that the marker is out of
 * reach: an ID3v2 tag with a cover in front of it can be larger than the window.
 */
const streamInfoMd5 = async (source: OpenFileBytes) =>
  flacStreamInfoMd5(source.start(STREAMINFO_WINDOW)) ??
  flacStreamInfoMd5(await source.whole());

/** FLAC STREAMINFO MD5 (`basis: "pcm"`), the only format that supports it. */
async function pcmChecksum(
  source: OpenFileBytes,
  format: string,
): Promise<MediaChecksum> {
  // Case-insensitive like `mediaRanges`: the AudioFile reports "FLAC" while
  // callers pass the extension ("flac"), and a case-sensitive compare here
  // would reject a FLAC file the walks handle without complaint.
  if (format.toUpperCase() !== "FLAC") {
    throw unsupportedOperation('mediaChecksum({ basis: "pcm" })', format, [
      "FLAC",
    ]);
  }
  const md5 = await streamInfoMd5(source);
  if (md5 === undefined) {
    throw taglibError(
      "INVALID_FORMAT",
      "The FLAC stream has no STREAMINFO block to take the digest from",
      {},
    );
  }
  return {
    source: "flac-streaminfo-md5",
    algorithm: "md5",
    hex: md5,
    bytesHashed: 16,
  };
}

export async function mediaChecksum(
  source: OpenFileBytes,
  format: string,
  options: MediaChecksumOptions = {},
): Promise<MediaChecksum> {
  if (options.basis === "pcm") return pcmChecksum(source, format);

  const bytes = await source.whole();
  // A fallback already carries the whole file as one range, so this is also the
  // whole-file path — `kind` is the only authority on which it was.
  const walk = mediaRanges(format, bytes);
  const payload = joinRanges(bytes, walk.ranges);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return {
    source: walk.kind === "ranges" ? "audio-payload" : "file",
    algorithm: "sha256",
    hex,
    bytesHashed: payload.length,
  };
}
