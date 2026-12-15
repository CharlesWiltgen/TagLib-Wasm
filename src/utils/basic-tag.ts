/**
 * Scalar basic-tag strings for the native `_tag` map projected by TagLib's
 * Tag accessors.
 */
import { firstValueString } from "./mirror-fields.ts";

export const BASIC_TAG_FIELDS = [
  "title",
  "artist",
  "album",
  "comment",
  "genre",
] as const;

export type BasicTagField = (typeof BASIC_TAG_FIELDS)[number];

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
