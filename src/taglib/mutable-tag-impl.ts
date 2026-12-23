/**
 * @fileoverview The mutable `tag()` facade over a FileHandle.
 *
 * Every getter reads the live property projection and every setter is a
 * property edit (src/utils/basic-tag.ts owns the mapping), so a scalar write
 * changes every copy of the field exactly as setProperties does.
 */

import { invalidArgument } from "../errors/argument-error.ts";
import type { FileHandle } from "../wasm.ts";
import type { MutableTag } from "./mutable-tag.ts";
import {
  type BasicTagField,
  basicTagDate,
  basicTagDateEdit,
  basicTagEdit,
  basicTagFromProperties,
  basicTagTrackEdit,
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
    throw invalidArgument(
      field,
      `${field} must be a finite number: got ${String(value)}`,
      { operation: "write" },
    );
  }
  if (value <= 0) return 0;
  const truncated = Math.trunc(value);
  if (truncated > UINT32_MAX) {
    throw invalidArgument(
      field,
      `${field} is outside TagLib's unsigned 32-bit range: got ${value}`,
      { operation: "write" },
    );
  }
  return truncated;
}

/**
 * A text setter's argument, which TypeScript types as a string but plain
 * JavaScript can pass as anything: a non-string would be written as its
 * String() form ("undefined", "null", "a,b"), so it is rejected.
 */
function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw invalidArgument(
      field,
      `${field} must be a string: got ${value === null ? "null" : typeof value}`,
      { operation: "write" },
    );
  }
  return value;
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
    get: () => basicTagDate(handle.getProperties()),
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

  /** Apply the edit \`build\` makes over the current properties, if any. */
  const edit = (
    build: (
      current: ReturnType<FileHandle["getProperties"]>,
    ) => Record<string, string[]>,
  ) => {
    const changes = build(handle.getProperties());
    if (Object.keys(changes).length > 0) handle.setProperties(changes);
    return tag;
  };
  const setText = (field: BasicTagField) => (value: string) => {
    const text = requireString(value, field);
    return edit((current) => basicTagEdit(field, text, current));
  };
  tag.setTitle = setText("title");
  tag.setArtist = setText("artist");
  tag.setAlbum = setText("album");
  tag.setComment = setText("comment");
  tag.setGenre = setText("genre");
  tag.setYear = (value) => {
    const year = normalizeUnsignedInt(value, "year");
    return edit((current) => basicTagEdit("year", year, current));
  };
  tag.setDate = (value) => {
    const date = requireString(value, "date");
    return edit((current) => basicTagDateEdit(date, current));
  };
  tag.setTrack = (value, total) => {
    const track = normalizeUnsignedInt(value, "track");
    const stated =
      total === undefined
        ? undefined
        : normalizeUnsignedInt(total, "track total");
    return edit((current) => basicTagTrackEdit(current, track, stated));
  };
  return tag;
}
