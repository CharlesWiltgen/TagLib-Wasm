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
import { GENERAL_EXTENDED_PROPERTIES } from "../constants/general-extended-properties.ts";
import type { BasicTagData } from "../types/tags.ts";
import { parseLeadingInt, parseYear } from "./mirror-fields.ts";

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

/**
 * The legacy spellings of the year and track, which TagLib's
 * XiphComment::year()/track() fall back to (xiphcomment.cpp). They are copies
 * of the same field on every format (a TXXX:YEAR included): every typed read
 * (tag(), readTags()) falls back to them, and every year or track edit
 * removes them.
 */
export const LEGACY_SCALAR_KEYS = { year: "YEAR", track: "TRACKNUM" } as const;

/** The removal of `field`'s legacy copy that every year or track edit carries. */
export function legacyKeyRemoval(
  field: "year" | "track",
): Record<string, string[]> {
  return { [LEGACY_SCALAR_KEYS[field]]: [] };
}

/** TagLib's join for a multi-value field read as one string (Tag::joinTagValues). */
const JOIN = " / ";

type PropertyValues = Readonly<Record<string, readonly string[] | undefined>>;

/** A year or track number from its raw value: 0 when none or negative. */
function scalarNumber(field: "year" | "track", text: string): number {
  const parsed = field === "year" ? parseYear(text) : parseLeadingInt(text);
  return Math.max(0, parsed ?? 0);
}

/** The first non-empty value of `key`, or "". */
function firstValue(props: PropertyValues, key: string): string {
  return props[key]?.find((value) => value !== "") ?? "";
}

/** The scalar fields a property map reports; see the file comment. */
export function basicTagFromProperties(props: PropertyValues): BasicTagData {
  const text = (field: BasicTagField) =>
    (props[SCALAR_KEYS[field]] ?? []).join(JOIN);
  const numeric = (field: "year" | "track") =>
    scalarNumber(
      field,
      firstValue(props, SCALAR_KEYS[field]) ||
        firstValue(props, LEGACY_SCALAR_KEYS[field]),
    );
  return {
    title: text("title"),
    artist: text("artist"),
    album: text("album"),
    comment: text("comment"),
    genre: text("genre"),
    year: numeric("year"),
    track: numeric("track"),
  };
}

/** The full release date `tag().date` reads: DATE, else the legacy YEAR. */
export function basicTagDate(props: PropertyValues): string | undefined {
  return (
    firstValue(props, SCALAR_KEYS.year) ||
    firstValue(props, LEGACY_SCALAR_KEYS.year) ||
    undefined
  );
}

/**
 * The property edit for writing back what a scalar field reads: `key` as it is
 * stored, not as the read joined (" / ") or narrowed it ("1986-03-25" reads 1986,
 * "A1" reads 0). The native layer changes nothing for a value written as it is
 * stored, beyond copying one that only another tag holds into the format's own
 * (ADR-012). No edit when `key` stores no text: a legacy YEAR stands in for DATE.
 */
function storedEdit(
  current: PropertyValues,
  key: string,
): Record<string, string[]> {
  const stored = current[key];
  return stored?.some((value) => value !== "") ? { [key]: [...stored] } : {};
}

/**
 * The property edit a scalar setter makes over the file's `current`
 * properties: an empty string or a 0 year or track clears the field, as
 * TagLib's own setters do. Writing back what the field reads is no edit.
 */
export function basicTagEdit<F extends keyof BasicTagData>(
  field: F,
  value: BasicTagData[F],
  current: PropertyValues,
): Record<string, string[]> {
  const key = SCALAR_KEYS[field];
  if (basicTagFromProperties(current)[field] === value) {
    return storedEdit(current, key);
  }
  const cleared = value === "" || value === 0;
  if (field === "year" || field === "track") {
    return basicTagRawEdit(field, cleared ? "" : String(value));
  }
  return { [key]: cleared ? [] : [String(value)] };
}

/** The edit `setDate(raw)` makes, with basicTagEdit's write-back rule. */
export function basicTagDateEdit(
  raw: string,
  current: PropertyValues,
): Record<string, string[]> {
  return raw === (basicTagDate(current) ?? "")
    ? storedEdit(current, SCALAR_KEYS.year)
    : basicTagRawEdit("year", raw);
}

/**
 * The property edit for a raw year or track value (`setDate("1975-10-31")`,
 * `setTrack(3, 12)` as "3/12"): "" clears. The legacy Xiph copy is removed.
 */
export function basicTagRawEdit(
  field: "year" | "track",
  raw: string,
): Record<string, string[]> {
  return {
    [SCALAR_KEYS[field]]: raw === "" ? [] : [raw],
    ...legacyKeyRemoval(field),
  };
}

/**
 * The property edit `setTrack(track, total)` makes. A bare number keeps the
 * file's total (the native pair owner, src/capi/taglib_pair_totals.h), so
 * only an explicit non-positive total clears it; 0 clears the track.
 */
export function basicTagTrackEdit(
  current: PropertyValues,
  track: number,
  total?: number,
): Record<string, string[]> {
  if (track === 0 || total === undefined) {
    return basicTagEdit("track", track, current);
  }
  if (total > 0) return basicTagRawEdit("track", `${track}/${total}`);
  return {
    ...basicTagRawEdit("track", String(track)),
    [GENERAL_EXTENDED_PROPERTIES.totalTracks.key]: [],
  };
}
