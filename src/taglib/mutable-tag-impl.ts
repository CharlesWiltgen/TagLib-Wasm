/**
 * @fileoverview The mutable `tag()` facade over a FileHandle.
 *
 * Extracted from audio-file-base.ts, which the additions for taglib-qpl/bnhl/eq3
 * pushed past CLAUDE.md's 250-line limit. This is the whole of the basic-tag
 * surface: five plain string fields plus the two that are backed by a raw
 * string with a numeric mirror (`date`/`year`, `trackNumber`/`track`), whose
 * write rules are the interesting part.
 *
 * Getters follow the live handle on every read. A facade retained across a
 * `save()` must report the rendered representation (for example MOD's 20-byte
 * title truncation), and after a failed save settles the handle invalid it
 * must reject rather than serve a stale snapshot.
 */

import type { BasicTagData } from "../types/tags.ts";
import type { FileHandle } from "../wasm.ts";
import type { MutableTag } from "./mutable-tag.ts";
import { toTagLibKey } from "../constants/properties.ts";
import { BASIC_WIRE_KEYS, isBasicTagField } from "../utils/basic-tag.ts";
import { TYPED_DATE_INTENT_KEY } from "./live-property-encoding.ts";

/** Wire key for the raw track field, whose value may be "n" or "n/total". */
const RAW_TRACK_WIRE_KEY = toTagLibKey("trackNumber"); // "TRACKNUMBER"

/** Getters backed by BasicTagData's plain string fields. */
const TAG_GETTER_FIELDS = [
  "title",
  "artist",
  "album",
  "comment",
  "genre",
] as const;

/** Define the read-only surface; every getter reads the current handle. */
function buildGetters(handle: FileHandle): MutableTag {
  const tag = {} as MutableTag;
  for (const field of TAG_GETTER_FIELDS) {
    Object.defineProperty(tag, field, {
      enumerable: true,
      configurable: true,
      get: () => handle.getTagData()[field],
    });
  }
  Object.defineProperties(tag, {
    year: {
      enumerable: true,
      configurable: true,
      get: () => handle.getTagData().year,
    },
    track: {
      enumerable: true,
      configurable: true,
      get: () => handle.getTagData().track,
    },
    date: {
      enumerable: true,
      configurable: true,
      get: () => handle.getProperty("DATE") || undefined, // "DATE" = toTagLibKey("date")
    },
  });
  return tag;
}

/**
 * Apply a track write. An explicit total writes the pair the caller asked for
 * (or the bare number when it is non-positive); an omitted total preserves a
 * pair the file already states.
 */
function stageTrackWrite(
  handle: FileHandle,
  value: number,
  total?: number,
): void {
  // A non-positive value is a clear, not a renumbering, so it must reach
  // setTagData as 0 rather than staging "0/12" or a negative string that the
  // unsigned native parser would wrap — with or without a total.
  if (value <= 0) {
    handle.setTagData({ track: 0 });
    return;
  }
  if (total !== undefined) {
    // The raw TRACKNUMBER is the one canonical pair field on both backends.
    // A positive total writes "n/total"; a non-positive one must drop the
    // denominator. On MP4 a bare single-property write preserves the live
    // trkn/disk denominator, so use the replace-pair property-map kind there.
    if (total > 0) {
      handle.setProperty(RAW_TRACK_WIRE_KEY, `${value}/${total}`);
    } else if (handle.isMP4()) {
      handle.setProperties({ [RAW_TRACK_WIRE_KEY]: [String(value)] });
    } else {
      handle.setProperty(RAW_TRACK_WIRE_KEY, String(value));
    }
    return;
  }
  // ID3v2::Tag::setTrack replaces the whole TRCK/trkn field, so a bare number
  // over a stated "3/12" would destroy the total. When the raw field carries a
  // pair, rewrite it through the property surface with the new numerator
  // (taglib-eq3). A non-positive value is a clear and takes the setTagData path.
  // MP4 resolves the live trkn/disk denominator at its native owner; its
  // flattened TRACKNUMBER property can be fed by an unrelated freeform twin.
  const existing =
    value > 0 && !handle.isMP4() ? handle.getProperty(RAW_TRACK_WIRE_KEY) : "";
  const slash = existing.indexOf("/");
  if (slash !== -1) {
    handle.setProperty(RAW_TRACK_WIRE_KEY, `${value}${existing.slice(slash)}`);
  } else {
    handle.setTagData({ track: value });
  }
}

/** `setDate("")` is a coherent clear of BOTH date and year. */
function stageDateWrite(handle: FileHandle, value: string): void {
  handle.setProperties({
    DATE: value === "" ? [] : [value],
    [TYPED_DATE_INTENT_KEY]: ["1"],
  });
}

/**
 * A multi-value field reads as one string, so writing that read back would
 * collapse the field to it. Only that echo is skipped: a single-value write,
 * including one that only restates a value read from a secondary tag (ID3v1
 * under ID3v2), still goes through, so it lands in the primary tag.
 */
function echoesMultiValue(
  handle: FileHandle,
  field: keyof BasicTagData,
  value: unknown,
): boolean {
  if (!isBasicTagField(field) || typeof value !== "string") return false;
  const values = handle.getProperties()[BASIC_WIRE_KEYS[field]];
  return (
    values !== undefined &&
    values.length > 1 &&
    value === handle.getTagData()[field]
  );
}

/** Build the mutable tag facade. Reads follow the current handle state. */
export function buildMutableTag(handle: FileHandle): MutableTag {
  // Validate eagerly (an invalidated handle rejects tag()) and build a facade
  // whose getters read through to the handle after saves and writes.
  handle.getTagData();
  const tag = buildGetters(handle);

  const setBasic = <K extends keyof BasicTagData>(
    field: K,
    value: BasicTagData[K],
  ) => {
    if (echoesMultiValue(handle, field, value)) return tag;
    handle.setTagData({ [field]: value });
    return tag;
  };

  tag.setTitle = (value) => setBasic("title", value);
  tag.setArtist = (value) => setBasic("artist", value);
  tag.setAlbum = (value) => setBasic("album", value);
  tag.setComment = (value) => setBasic("comment", value);
  tag.setGenre = (value) => setBasic("genre", value);
  tag.setYear = (value) => setBasic("year", value);
  tag.setTrack = (value, total) => {
    stageTrackWrite(handle, value, total);
    return tag;
  };
  tag.setDate = (value) => {
    stageDateWrite(handle, value);
    return tag;
  };
  return tag;
}
