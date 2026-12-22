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
} from "../constants/properties.ts";
import type { ExtendedTag, TagInput } from "../types.ts";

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
 * Whether `field` is written as text: a property of PROPERTIES, another form of one, or
 * a name of its own as a file stores it ("MYCUSTOM"). These are the text fields that
 * readTags() gives. Another spelling of a property ("ALBUM") is none, and neither is a
 * name in small letters that is no property, which is likely misspelled.
 */
export function isTextField(field: string): boolean {
  if (Object.hasOwn(PROPERTIES, field) || Object.hasOwn(FORMS, field)) {
    return true;
  }
  return asciiUpper(field) === field && fromTagLibKey(field) === field;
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
};

/** Whether `field` is a name of a tag field at all. */
export function isTagField(field: string): boolean {
  return isTextField(field) || Object.hasOwn(STRUCTURED_FIELDS, field);
}
