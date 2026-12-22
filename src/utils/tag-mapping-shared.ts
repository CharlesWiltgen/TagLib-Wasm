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

const isIntrinsic = (field: string): boolean =>
  INTRINSIC_PROPERTIES.includes(toTagLibKey(field));

/**
 * The field that `field` is a text form of, if any: some formats state a rating and
 * chapters as text. As such it would replace those of the file it is written to.
 */
function structuredForm(field: string): "ratings" | "chapters" | undefined {
  if (field === "RATING") return "ratings";
  return /^CHAPTER\d+(NAME|URL)?$/.test(field) ? "chapters" : undefined;
}

const OLD_NAMES: readonly string[] = Object.values(LEGACY_SCALAR_KEYS);

/**
 * Whether `field` is written as text: a property of PROPERTIES, another form of one, or
 * a name of its own as a file stores it ("MYCUSTOM"). These are the text fields that
 * readTags() gives, without those that belong to the audio, a rating or chapters. Another spelling of a
 * property ("ALBUM", "YEAR") is none, and neither is a name in small letters that is no
 * property, which is likely misspelled.
 */
export function isTextField(field: string): boolean {
  if (isIntrinsic(field) || structuredForm(field) !== undefined) return false;
  if (Object.hasOwn(PROPERTIES, field) || Object.hasOwn(FORMS, field)) {
    return true;
  }
  return (
    asciiUpper(field) === field &&
    fromTagLibKey(field) === field &&
    !OLD_NAMES.includes(field)
  );
}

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

/**
 * Whether `field` of `tags` is written, or left to a method of its own as documented.
 * The text of a rating or of chapters is so only beside the field that states the same:
 * without that, nothing else tells the caller that it is not written.
 */
export function isTagField(
  field: string,
  tags: Readonly<Record<string, unknown>>,
): boolean {
  const structured = structuredForm(field);
  if (structured !== undefined) return tags[structured] !== undefined;
  return (
    isTextField(field) ||
    isIntrinsic(field) ||
    Object.hasOwn(STRUCTURED_FIELDS, field)
  );
}
