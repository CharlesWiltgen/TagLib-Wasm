/**
 * The scalar projection behind `tag()`: each basic field is the FIRST value of
 * its property map entry, on every backend.
 *
 * Emscripten used TagLib's Tag accessors for title/artist/album/genre, whose
 * multi-value join ("T1 / T2") made the same file read differently from WASI's
 * first-value snapshot and turned a write-back into a collapse on one side
 * only (taglib-6ubi.14). One projection over the property map removes the
 * seam: both backends already expose the same map, ID3v1-only values included.
 */
import { toTagLibKey } from "../constants/properties.ts";
import { firstValueString } from "./mirror-fields.ts";

export const BASIC_TAG_FIELDS = [
  "title",
  "artist",
  "album",
  "comment",
  "genre",
] as const;

export type BasicTagField = (typeof BASIC_TAG_FIELDS)[number];

/** The TagLib wire key each scalar field projects from. */
export const BASIC_WIRE_KEYS: Readonly<Record<BasicTagField, string>> = {
  title: toTagLibKey("title"),
  artist: toTagLibKey("artist"),
  album: toTagLibKey("album"),
  comment: toTagLibKey("comment"),
  genre: toTagLibKey("genre"),
};

/** True when `field` is one of the five scalar fields (not year/track). */
export function isBasicTagField(field: string): field is BasicTagField {
  return (BASIC_TAG_FIELDS as readonly string[]).includes(field);
}

/** The five scalar fields as strings: first value, "" when absent. */
export function basicTagStrings(
  lookup: (field: BasicTagField) => unknown,
): Record<BasicTagField, string> {
  const result = {} as Record<BasicTagField, string>;
  for (const field of BASIC_TAG_FIELDS) {
    result[field] = firstValueString(lookup(field));
  }
  return result;
}
