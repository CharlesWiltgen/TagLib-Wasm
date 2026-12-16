/**
 * The `tag()` scalar fields as property reads and edits: the one mapping
 * between TagLib's Tag interface (title, artist, album, comment, genre, year,
 * track) and the property keys that carry them, for both backends.
 *
 * A scalar is a view of the property projection, never a second write path:
 * every setter is a property edit (so every copy of the field changes, and a
 * comment write touches only the bare comment), and every getter reads the
 * same map `properties()` reports.
 */
import { BASIC_PROPERTIES } from "../constants/basic-properties.ts";
import type { BasicTagData } from "../types/tags.ts";

export const BASIC_TAG_FIELDS = [
  "title",
  "artist",
  "album",
  "comment",
  "genre",
] as const;

export type BasicTagField = (typeof BASIC_TAG_FIELDS)[number];

/** The property key each scalar field reads and writes. */
const SCALAR_KEYS = {
  title: BASIC_PROPERTIES.title.key,
  artist: BASIC_PROPERTIES.artist.key,
  album: BASIC_PROPERTIES.album.key,
  comment: BASIC_PROPERTIES.comment.key,
  genre: BASIC_PROPERTIES.genre.key,
  year: BASIC_PROPERTIES.date.key,
  track: BASIC_PROPERTIES.trackNumber.key,
} as const satisfies Record<keyof BasicTagData, string>;

/** The scalar property key of \`field\`. */
export function scalarPropertyKey(field: keyof BasicTagData): string {
  return SCALAR_KEYS[field];
}

/** Xiph's legacy year field; TagLib's XiphComment::year() falls back to it. */
const LEGACY_YEAR_KEY = "YEAR";

/** TagLib's join for a multi-value field read as one string (Tag::joinTagValues). */
const JOIN = " / ";

type PropertyValues = Readonly<Record<string, readonly string[] | undefined>>;

/**
 * The leading decimal number of \`text\`, as TagLib's String::toInt reads a
 * year or track ("2025-05-01" is 2025, "5/12" is 5); 0 when it has none or is
 * negative.
 */
function leadingNumber(text: string): number {
  const match = /^\s*\+?(\d+)/.exec(text);
  return match === null ? 0 : Number(match[1]);
}

/** The first non-empty value of \`key\`, or "". */
function firstValue(props: PropertyValues, key: string): string {
  return props[key]?.find((value) => value !== "") ?? "";
}

/** The scalar fields a property map reports; see the file comment. */
export function basicTagFromProperties(props: PropertyValues): BasicTagData {
  const text = (field: BasicTagField) =>
    (props[SCALAR_KEYS[field]] ?? []).join(JOIN);
  const date =
    firstValue(props, SCALAR_KEYS.year) || firstValue(props, LEGACY_YEAR_KEY);
  return {
    title: text("title"),
    artist: text("artist"),
    album: text("album"),
    comment: text("comment"),
    genre: text("genre"),
    // ID3v2::Tag::year() reads the first four characters (id3v2tag.cpp).
    year: leadingNumber(date.slice(0, 4)),
    track: leadingNumber(firstValue(props, SCALAR_KEYS.track)),
  };
}

/**
 * The property edit a scalar setter makes: an empty string or a 0 year or
 * track clears the field, as TagLib's own setters do.
 */
export function basicTagEdit<F extends keyof BasicTagData>(
  field: F,
  value: BasicTagData[F],
): Record<string, string[]> {
  const cleared = value === "" || value === 0;
  return { [SCALAR_KEYS[field]]: cleared ? [] : [String(value)] };
}
