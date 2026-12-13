/**
 * @fileoverview The mutable `tag()` facade over a FileHandle.
 *
 * Extracted from audio-file-base.ts, which the additions for taglib-qpl/bnhl/eq3
 * pushed past CLAUDE.md's 250-line limit. This is the whole of the basic-tag
 * surface: five plain string fields plus the two that are backed by a raw
 * string with a numeric mirror (`date`/`year`, `trackNumber`/`track`), whose
 * write rules are the interesting part.
 */

import type { BasicTagData } from "../types/tags.ts";
import type { FileHandle } from "../wasm.ts";
import type { MutableTag } from "./mutable-tag.ts";
import { toTagLibKey } from "../constants/properties.ts";
import { isBasicTagField } from "../utils/basic-tag.ts";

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

type TagState = { data: BasicTagData };

/**
 * Define the read-only surface on a fresh tag object. The getters close over
 * `state.data`, which every setter refreshes from the handle.
 */
function buildGetters(state: TagState, handle: FileHandle): MutableTag {
  const tag = {} as MutableTag;
  for (const field of TAG_GETTER_FIELDS) {
    Object.defineProperty(tag, field, {
      enumerable: true,
      configurable: true,
      get: () => state.data[field],
    });
  }
  Object.defineProperties(tag, {
    year: {
      enumerable: true,
      configurable: true,
      get: () => state.data.year,
    },
    track: {
      enumerable: true,
      configurable: true,
      get: () => state.data.track,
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
 * Apply a track write as COMPONENTS (plan §A3): `setTrack(n)` is a typed
 * numerator, `setTrack(n, t)` adds a typed total, and a non-positive number is
 * a whole-family clear. No write path reads the file to compose "n/t".
 */
function stageTrackWrite(
  handle: FileHandle,
  value: number,
  total?: number,
): void {
  if (handle.stagePairWrite) {
    if (value <= 0) {
      handle.stagePairWrite({ track: { familyClear: true } });
    } else if (total === undefined) {
      handle.stagePairWrite({ track: { number: [String(value)] } });
    } else if (total > 0) {
      handle.stagePairWrite({
        track: { number: [String(value)], total: [String(total)] },
      });
    } else {
      handle.stagePairWrite({
        track: { number: [String(value)], totalClear: true },
      });
    }
    return;
  }
  // Legacy fallback for non-library test doubles.
  if (value > 0 && total !== undefined) {
    if (total > 0) {
      handle.setProperty(RAW_TRACK_WIRE_KEY, `${value}/${total}`);
    } else {
      handle.setProperties({
        [RAW_TRACK_WIRE_KEY]: [String(value)],
        TRACKTOTAL: [],
      });
    }
    return;
  }
  const existing = value > 0 ? handle.getProperty(RAW_TRACK_WIRE_KEY) : "";
  const slash = existing.indexOf("/");
  if (slash !== -1) {
    handle.setProperty(RAW_TRACK_WIRE_KEY, `${value}${existing.slice(slash)}`);
  } else {
    handle.setTagData({ track: value });
  }
}

/** `setDate("")` is a coherent clear of BOTH date and year. */
function stageDateWrite(handle: FileHandle, value: string): void {
  if (value === "") {
    handle.setTagData({ year: 0 }); // coherent clear: drops BOTH date and year
  } else {
    handle.setProperty("DATE", value);
  }
}

/**
 * A multi-value field reads as one string, so writing that read back would
 * collapse the field to it. Only that echo is skipped: a single-value write,
 * including one that only restates a value read from a secondary tag (ID3v1
 * under ID3v2), still goes through, so it lands in the primary tag.
 *
 * The provenance is the SELECTED owner's entry (the same tag the scalar read
 * came from), never the primary-only property map: a value living in a
 * secondary tag is invisible there, and consulting it broadcast the first
 * value back over the owner's list.
 */
function echoesMultiValue(
  handle: FileHandle,
  field: keyof BasicTagData,
  value: unknown,
): boolean {
  if (!isBasicTagField(field) || typeof value !== "string") return false;
  const staged = handle.getEditedFields?.()[field];
  if (staged !== undefined) {
    return staged !== null && staged.length > 1 && value === staged[0];
  }
  return (
    handle.isScalarMultiValue?.(field) === true &&
    value === handle.getTagData()[field]
  );
}

/** Build the mutable tag facade. Reads re-snapshot after every write. */
export function buildMutableTag(handle: FileHandle): MutableTag {
  const state: TagState = { data: handle.getTagData() };
  const tag = buildGetters(state, handle);

  const refresh = () => {
    state.data = handle.getTagData();
    return tag;
  };

  const setBasic = <K extends keyof BasicTagData>(
    field: K,
    value: BasicTagData[K],
  ) => {
    if (echoesMultiValue(handle, field, value)) return refresh();
    handle.setTagData({ [field]: value });
    return refresh();
  };

  tag.setTitle = (value) => setBasic("title", value);
  tag.setArtist = (value) => setBasic("artist", value);
  tag.setAlbum = (value) => setBasic("album", value);
  tag.setComment = (value) => setBasic("comment", value);
  tag.setGenre = (value) => setBasic("genre", value);
  tag.setYear = (value) => setBasic("year", value);
  tag.setTrack = (value, total) => {
    stageTrackWrite(handle, value, total);
    return refresh();
  };
  tag.setDate = (value) => {
    stageDateWrite(handle, value);
    return refresh(); // re-read so `year` reflects the change immediately
  };
  return tag;
}
