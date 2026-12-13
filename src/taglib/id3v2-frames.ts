/**
 * Validation and mapping helpers for the raw ID3v2 frame API (taglib-b67).
 */

import { MetadataError, UnsupportedFormatError } from "../errors/classes.ts";
import type { RawId3v2Frame } from "../wasm.ts";
import type { Id3v2Frame } from "../constants/complex-properties.ts";

const FRAME_ID_PATTERN = /^[A-Z0-9]{4}$/;

export function assertMp3(format: string, operation = "id3v2Frames"): void {
  // ADTS / raw AAC carries ID3v2 as well (TagLib parses both through
  // MPEG::File), so the frame API accepts "AAC" too (taglib-v4n).
  if (format !== "MP3" && format !== "AAC") {
    throw new UnsupportedFormatError(format, ["MP3", "AAC"], { operation });
  }
}

export function assertFrameId(id: string, operation: "read" | "write"): void {
  if (!FRAME_ID_PATTERN.test(id)) {
    throw new MetadataError(
      operation,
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

/**
 * The ID3v2 frame each basic-field write creates. A staged raw REMOVAL of one
 * of these IDs is superseded by a later typed or property write to that field:
 * the live handle applied the removal first, so a rebuild must replay the
 * value instead of re-deleting it. Raw writes (non-empty bodies) are not
 * superseded — the live handle keeps raw bytes ahead of a later typed setter
 * (I3 spec amendment), and replaying them last reproduces that.
 */
const BASIC_FIELD_FRAME_IDS: Readonly<Record<string, string>> = {
  TITLE: "TIT2",
  title: "TIT2",
  ARTIST: "TPE1",
  artist: "TPE1",
  ALBUM: "TALB",
  album: "TALB",
  COMMENT: "COMM",
  comment: "COMM",
  GENRE: "TCON",
  genre: "TCON",
  DATE: "TDRC",
  date: "TDRC",
  year: "TDRC",
  TRACKNUMBER: "TRCK",
  trackNumber: "TRCK",
  track: "TRCK",
};

/**
 * Drop staged raw removals that a later write to the same field supersedes.
 * Returns the same object when nothing changes, so callers can keep the
 * reference.
 */
export function retireSupersededRawRemovals(
  staged: Record<string, Uint8Array[]> | undefined,
  fields: readonly string[],
): Record<string, Uint8Array[]> | undefined {
  if (staged === undefined) return undefined;
  let next = staged;
  for (const field of fields) {
    const id = BASIC_FIELD_FRAME_IDS[field];
    if (id === undefined) continue;
    const entry = next[id];
    if (entry === undefined || entry.length > 0) continue;
    if (next === staged) next = { ...staged };
    delete next[id];
  }
  return next;
}

/** Normalize a handle-level frame for the public API (zero flags → absent). */
export function toPublicFrame(frame: RawId3v2Frame): Id3v2Frame {
  return {
    id: frame.id,
    data: frame.data,
    ...(frame.flags ? { flags: frame.flags } : {}),
  };
}
