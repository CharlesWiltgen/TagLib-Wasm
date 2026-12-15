/**
 * @fileoverview The mutable `tag()` facade over a FileHandle.
 *
 * Getters follow the live handle on every read. Scalar setters call TagLib's
 * Tag setters through the handle; `date` and explicit track totals use the
 * PropertyMap surface through setProperty.
 */

import type { FileHandle } from "../wasm.ts";
import type { MutableTag } from "./mutable-tag.ts";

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
      get: () => handle.getTagData()[field],
    });
  }
  Object.defineProperty(tag, "date", {
    enumerable: true,
    configurable: true,
    get: () => handle.getProperty("DATE") || undefined,
  });
  return tag;
}

/** Build the mutable tag facade. Reads follow the current handle state. */
export function buildMutableTag(handle: FileHandle): MutableTag {
  // Validate eagerly (an invalidated handle rejects tag()) and build a facade
  // whose getters read through to the handle after saves and writes.
  handle.getTagData();
  const tag = buildGetters(handle);

  tag.setTitle = (value) => {
    handle.setTagData({ title: value });
    return tag;
  };
  tag.setArtist = (value) => {
    handle.setTagData({ artist: value });
    return tag;
  };
  tag.setAlbum = (value) => {
    handle.setTagData({ album: value });
    return tag;
  };
  tag.setComment = (value) => {
    handle.setTagData({ comment: value });
    return tag;
  };
  tag.setGenre = (value) => {
    handle.setTagData({ genre: value });
    return tag;
  };
  tag.setYear = (value) => {
    handle.setTagData({ year: value });
    return tag;
  };
  tag.setDate = (value) => {
    handle.setProperty("DATE", value);
    return tag;
  };
  tag.setTrack = (value, total) => {
    if (value <= 0) {
      handle.setTagData({ track: 0 });
    } else if (total !== undefined) {
      handle.setProperty(
        "TRACKNUMBER",
        total > 0 ? `${value}/${total}` : String(value),
      );
    } else {
      handle.setTagData({ track: value });
    }
    return tag;
  };
  return tag;
}
