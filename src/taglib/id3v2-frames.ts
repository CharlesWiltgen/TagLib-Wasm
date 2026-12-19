/**
 * Validation and mapping helpers for the raw ID3v2 frame API (taglib-b67).
 */

import { MetadataError, UnsupportedFormatError } from "../errors/classes.ts";
import type { RawId3v2Frame } from "../wasm.ts";
import type { Id3v2Frame } from "../constants/complex-properties.ts";

const FRAME_ID_PATTERN = /^[A-Z0-9]{4}$/;
const STORED_FRAME_ID_PATTERN = /^[A-Z0-9]{3,4}$/;

export function assertMp3(format: string, operation = "id3v2Frames"): void {
  // ADTS / raw AAC carries ID3v2 as well (TagLib parses both through
  // MPEG::File), so the frame API accepts "AAC" too (taglib-v4n).
  if (format !== "MP3" && format !== "AAC") {
    throw new UnsupportedFormatError(format, ["MP3", "AAC"], { operation });
  }
}

/**
 * The formats whose TagLib class carries an ID3v2 tag: the raw frame API
 * works on each (native file_carries_id3v2, taglib_id3v2_frames.h).
 */
const ID3V2_FORMATS = [
  "MP3",
  "AAC",
  "FLAC",
  "WAV",
  "AIFF",
  "DSF",
  "DSDIFF",
  "TTA",
] as const;

export function carriesId3v2(format: string): boolean {
  return (ID3V2_FORMATS as readonly string[]).includes(format);
}

export function assertId3v2Format(format: string): void {
  if (!carriesId3v2(format)) {
    throw new UnsupportedFormatError(format, [...ID3V2_FORMATS], {
      operation: "id3v2Frames",
    });
  }
}

/** A frame of an ID3v2.2 tag without a newer name keeps its three characters. */
export function assertFrameId(
  id: string,
  operation: "read" | "write" | "remove",
): void {
  const stored = operation !== "write" && STORED_FRAME_ID_PATTERN.test(id);
  if (!stored && !FRAME_ID_PATTERN.test(id)) {
    throw new MetadataError(
      operation === "read" ? "read" : "write",
      `Invalid ID3v2 frame ID: "${id}". Frame IDs must match [A-Z0-9]{4}`,
      id,
    );
  }
}

export function assertFrameBodies(id: string, data: Uint8Array[]): void {
  for (const body of data) {
    if (body.length === 0) {
      throw new MetadataError(
        "write",
        "Frame data must not be empty: zero-size ID3v2 frames are invalid",
        id,
      );
    }
  }
}

/** Normalize a handle-level frame for the public API (zero flags → absent). */
export function toPublicFrame(frame: RawId3v2Frame): Id3v2Frame {
  return {
    id: frame.id,
    data: frame.data,
    ...(frame.flags ? { flags: frame.flags } : {}),
  };
}
