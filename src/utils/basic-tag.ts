/**
 * The five scalar fields `tag()` projects, their TagLib wire keys, and the
 * first-value helper both backends share.
 *
 * `tag()` reads the per-tag union projection (the first tag in union priority
 * whose map holds a non-empty value), not the owning tag's property map; the
 * projection lives in the native read boundary and `property-surface.ts` /
 * Embind's `getBasicSurface`. Writes from the scalar setters are captured as
 * delta entries under these wire keys and applied like any other explicit
 * write, so a secondary-tag value is never rewritten from a read.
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
