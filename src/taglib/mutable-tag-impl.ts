/**
 * @fileoverview The mutable `tag()` facade over a FileHandle.
 *
 * Every getter reads the live property projection and every setter is a
 * property edit (src/utils/basic-tag.ts owns the mapping), so a scalar write
 * changes every copy of the field exactly as setProperties does.
 */

import type { FileHandle } from "../wasm.ts";
import type { MutableTag } from "./mutable-tag.ts";
import { MetadataError } from "../errors.ts";
import {
  basicTagEdit,
  basicTagFromProperties,
  scalarPropertyKey,
} from "../utils/basic-tag.ts";

const UINT32_MAX = 0xffffffff;

/**
 * One numeric policy for both bindings: TagLib's Tag year/track setters take
 * an unsigned 32-bit int. Normalize negative values to 0 (clear), truncate
 * fractions toward zero, and reject out-of-range or non-finite input before
 * it can wrap differently in Emscripten and WASI.
 */
function normalizeUnsignedInt(value: number, field: string): number {
  if (!Number.isFinite(value)) {
    throw new MetadataError(
      "write",
      `${field} must be a finite number: got ${String(value)}`,
    );
  }
  if (value <= 0) return 0;
  const truncated = Math.trunc(value);
  if (truncated > UINT32_MAX) {
    throw new MetadataError(
      "write",
      `${field} is outside TagLib's unsigned 32-bit range: got ${value}`,
    );
  }
  return truncated;
}

const OWNER = Symbol("tagOwner");

/** Define the read-only surface; every getter reads the current handle. */
function buildGetters(handle: FileHandle): MutableTag {
  const tag = {} as MutableTag;
  for (const field of [
    "title",
    "artist",
    "album",
    "comment",
    "genre",
    "year",
    "track",
  ] as const) {
    Object.defineProperty(tag, field, {
      enumerable: true,
      configurable: true,
      get: () => basicTagFromProperties(handle.getProperties())[field],
    });
  }
  Object.defineProperty(tag, "date", {
    enumerable: true,
    configurable: true,
    get: () => handle.getProperty(scalarPropertyKey("year")) || undefined,
  });
  return tag;
}

/**
 * Build the mutable tag facade. Reads follow the current handle state.
 * `owner` is the AudioFile registered for auto-disposal; the facade holds it
 * so dropping the wrapper alone cannot finalize a still-reachable tag.
 */
export function buildMutableTag(handle: FileHandle, owner: object): MutableTag {
  // Validate eagerly (an invalidated handle rejects tag()) and build a facade
  // whose getters read through to the handle after saves and writes.
  handle.getProperties();
  const tag = buildGetters(handle);
  Object.defineProperty(tag, OWNER, { value: owner });

  tag.setTitle = (value) => {
    handle.setProperties(basicTagEdit("title", value));
    return tag;
  };
  tag.setArtist = (value) => {
    handle.setProperties(basicTagEdit("artist", value));
    return tag;
  };
  tag.setAlbum = (value) => {
    handle.setProperties(basicTagEdit("album", value));
    return tag;
  };
  tag.setComment = (value) => {
    handle.setProperties(basicTagEdit("comment", value));
    return tag;
  };
  tag.setGenre = (value) => {
    handle.setProperties(basicTagEdit("genre", value));
    return tag;
  };
  tag.setYear = (value) => {
    handle.setProperties(
      basicTagEdit("year", normalizeUnsignedInt(value, "year")),
    );
    return tag;
  };
  tag.setDate = (value) => {
    handle.setProperty(scalarPropertyKey("year"), value);
    return tag;
  };
  tag.setTrack = (value, total) => {
    const track = normalizeUnsignedInt(value, "track");
    if (track === 0 || total === undefined) {
      handle.setProperties(basicTagEdit("track", track));
    } else {
      const normalizedTotal = normalizeUnsignedInt(total, "track total");
      handle.setProperty(
        scalarPropertyKey("track"),
        normalizedTotal > 0 ? `${track}/${normalizedTotal}` : String(track),
      );
    }
    return tag;
  };
  return tag;
}
