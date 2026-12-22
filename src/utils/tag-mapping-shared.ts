/**
 * Shared key sets for the typed PropertyMap bridge (taglib-saq6 split).
 *
 * Read and write halves must agree on which camelCase fields are basic and
 * which are numeric; keeping the tables here makes that one definition.
 */

import {
  asciiUpper,
  fromTagLibKey,
  PROPERTIES,
  type PropertyKey,
  toTagLibKey,
} from "../constants/properties.ts";
import type { ExtendedTag, TagInput } from "../types.ts";
import { LEGACY_SCALAR_KEYS } from "./basic-tag.ts";

export const BASIC_PROPERTY_KEYS: Record<string, string> = {
  title: "title",
  artist: "artist",
  album: "album",
  comment: "comment",
  genre: "genre",
  date: "year",
  trackNumber: "track",
};

export const BASIC_FIELDS: Record<string, true> = {
  title: true,
  artist: true,
  album: true,
  comment: true,
  genre: true,
  year: true,
  date: true,
  track: true,
  trackNumber: true,
};

export const NUMERIC_FIELDS: Record<string, true> = {
  year: true,
  track: true,
  discNumber: true,
  totalTracks: true,
  totalDiscs: true,
  bpm: true,
};

/** The fields of TagInput that are another form of a property, and not one themselves. */
const FORMS: { readonly [K in Exclude<keyof TagInput, PropertyKey>]-?: true } =
  {
    year: true,
    track: true,
    advisory: true,
  };

/**
 * Data that the audio needs to play as it should is a property of the audio, not
 * metadata (owner decision, 2026-12-20): the silence to skip for gapless playback,
 * which Apple stores as text or in an ID3v2 comment, and the speaker layout that the
 * FLAC tools store.
 */
export const INTRINSIC_PROPERTIES: readonly string[] = [
  "ITUNSMPB",
  "COMMENT:ITUNSMPB",
  "WAVEFORMATEXTENSIBLE_CHANNEL_MASK",
];

/** What readTags() gives beside the TagInput fields: each has methods of its own. */
const STRUCTURED_FIELDS: {
  readonly [K in Exclude<keyof ExtendedTag, keyof TagInput>]-?: true;
} = {
  pictures: true,
  ratings: true,
  chapters: true,
  bext: true,
  bextData: true,
  ixml: true,
  extraProperties: true,
  appleGaplessInfo: true,
};

const OLD_NAMES: readonly string[] = Object.values(LEGACY_SCALAR_KEYS);

/**
 * What a write of tags does with a field, by its name:
 *   - "text": it is written. A property of PROPERTIES, another form of one, or a name of
 *     its own as a file stores it ("MYCUSTOM").
 *   - "ratings", "chapters": it is not. It states that field as text, as some formats do,
 *     and would replace what the file it is written to has.
 *   - "elsewhere": it is not, as documented. It has methods of its own, or belongs to the
 *     audio.
 *   - "unknown": it is not. Another spelling of a property ("ALBUM", "YEAR"), or a name in
 *     small letters that is no property, which is likely misspelled.
 */
export type FieldKind =
  | "text"
  | "ratings"
  | "chapters"
  | "elsewhere"
  | "unknown";

export function fieldKind(field: string): FieldKind {
  if (field === "RATING") return "ratings";
  if (/^CHAPTER\d+(NAME|URL)?$/.test(field)) return "chapters";
  if (
    Object.hasOwn(STRUCTURED_FIELDS, field) ||
    INTRINSIC_PROPERTIES.includes(toTagLibKey(field))
  ) {
    return "elsewhere";
  }
  if (Object.hasOwn(PROPERTIES, field) || Object.hasOwn(FORMS, field)) {
    return "text";
  }
  const isOwnName =
    asciiUpper(field) === field &&
    fromTagLibKey(field) === field &&
    !OLD_NAMES.includes(field);
  return isOwnName ? "text" : "unknown";
}
