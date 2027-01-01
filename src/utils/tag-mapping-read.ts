/**
 * Read half of the typed PropertyMap bridge (taglib-saq6 split): PropertyMap
 * -> ExtendedTag, including the structured accessor fields.
 */

import type { AudioFile } from "../taglib/audio-file-interface.ts";
import type { ExtendedTag, PropertyMap } from "../types.ts";
import { fromTagLibKey } from "../constants/properties.ts";
// One definition of the narrowing convention, shared with the WASI handle so
// the handle and readTags() cannot disagree about what "3/12" narrows to.
import { parseLeadingInt as parseNumeric, parseYear } from "./mirror-fields.ts";
import { LEGACY_SCALAR_KEYS } from "./basic-tag.ts";
import { BASIC_PROPERTY_KEYS, NUMERIC_FIELDS } from "./tag-mapping-shared.ts";

/** Attach the structured fields that ride their own accessors. */
function attachStructuredFields(
  audioFile: AudioFile,
  tag: Record<string, unknown>,
): void {
  const pictures = audioFile.getPictures();
  if (pictures.length > 0) tag.pictures = pictures;
  const ratings = audioFile.getRatings();
  if (ratings.length > 0) tag.ratings = ratings;
  const lyrics = audioFile.getLyrics();
  if (lyrics.length > 0) tag.lyrics = lyrics;
  const chapters = audioFile.getChapters();
  if (chapters.length > 0) tag.chapters = chapters;

  const bext = audioFile.getBext();
  if (bext !== undefined) tag.bext = bext;
  const bextData = audioFile.getBextData();
  if (bextData !== undefined) tag.bextData = bextData;
  const ixml = audioFile.getIxml();
  if (ixml !== undefined) tag.ixml = ixml;
}

/**
 * Copy caller-requested raw wire keys from the PropertyMap. Lookup mirrors
 * getProperty's normalization — modeled keys appear under their camelCase name,
 * unmodeled keys under their verbatim wire name. Absent keys and empty strings
 * are omitted, never empty arrays.
 */
function attachExtraProperties(
  props: PropertyMap,
  tag: Record<string, unknown>,
  includeProperties?: string[],
): void {
  if (includeProperties === undefined || includeProperties.length === 0) return;
  const extraProperties: Record<string, string[]> = {};
  for (const wireKey of includeProperties) {
    const translated = fromTagLibKey(wireKey);
    const raw = Object.hasOwn(props, translated)
      ? props[translated]
      : undefined;
    const values = raw?.filter((v) => v !== "");
    if (values !== undefined && values.length > 0) {
      Object.defineProperty(extraProperties, wireKey, {
        value: values,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  if (Object.keys(extraProperties).length > 0) {
    tag.extraProperties = extraProperties;
  }
}

/**
 * Build a complete ExtendedTag from an open file: the text PropertyMap PLUS the
 * structured fields that ride their own accessors (pictures, ratings, lyrics,
 * chapters, bext/bextData, ixml). readTags and the batch readers share this so
 * the structured ExtendedTag fields are actually populated, not just declared
 * (taglib-0co). Each field is included only when present, mirroring how
 * {@link mapPropertiesToExtendedTag} omits absent text properties.
 */
export function readExtendedTag(
  audioFile: AudioFile,
  includeProperties?: string[],
): ExtendedTag {
  const props = audioFile.properties();
  const tag = mapPropertiesToExtendedTag(props) as Record<string, unknown>;
  attachStructuredFields(audioFile, tag);
  attachExtraProperties(props, tag, includeProperties);
  return tag;
}

/** Apply the basic text/numeric fields and their raw companions. */
function applyBasicProperties(
  props: PropertyMap,
  tag: Record<string, unknown>,
): void {
  for (const [propKey, tagField] of Object.entries(BASIC_PROPERTY_KEYS)) {
    const values = props[propKey];
    if (!values || values.length === 0) continue;
    if (tagField === "year" || tagField === "track") {
      const num =
        tagField === "year" ? parseYear(values[0]) : parseNumeric(values[0]);
      if (num !== undefined) tag[tagField] = num;
      // Preserve the full DATE string alongside the numeric year (taglib-bk7).
      if (propKey === "date") {
        tag.date = values.length === 1 ? values[0] : values;
      }
      // Same for TRACKNUMBER: the numeric `track` cannot represent "3/12" or
      // "03", so without the raw string a readTags() -> applyTags() round-trip
      // (the documented copy-tags-between-formats flow) writes back a bare "3"
      // and destroys the total. taglib-qpl fixed the wire boundary; this is the
      // same loss one layer up.
      if (propKey === "trackNumber") {
        tag.trackNumber = values.length === 1 ? values[0] : values;
      }
    } else {
      tag[tagField] = values;
    }
  }
}

/** The numbers that a file can store together with a total, as "3/12". */
export const NUMBERS_WITH_TOTAL = [
  ["trackNumber", "totalTracks"],
  ["discNumber", "totalDiscs"],
] as const;

/**
 * A pair written as "n/total" in ONE field is narrowed into number + total on
 * the typed surface only. The Wasm bridge no longer splits it on the PropertyMap
 * (taglib-asg: the two backends disagreed, and the raw string is canonical
 * now), but `totalTracks`/`totalDiscs` remain useful, and deriving them here is
 * additive — `properties().trackNumber` keeps the raw "3/12".
 */
function applyDerivedPairTotals(
  props: PropertyMap,
  tag: Record<string, unknown>,
): void {
  for (const [propKey, totalField] of NUMBERS_WITH_TOTAL) {
    // A total of 0 is not set, as TagLib reads a track or year of 0
    // (src/capi/taglib_pair_totals.h stated()).
    if (tag[totalField] === 0) delete tag[totalField];
    if (tag[totalField] !== undefined) continue;
    const raw = props[propKey]?.[0];
    const slash = raw?.indexOf("/") ?? -1;
    if (raw === undefined || slash === -1) continue;
    const total = parseNumeric(raw.slice(slash + 1));
    if (total !== undefined && total !== 0) tag[totalField] = total;
  }
}

/**
 * Legacy copies (YEAR, TRACKNUM; basic-tag.ts LEGACY_SCALAR_KEYS): DATE and
 * TRACKNUMBER are canonical, the legacy key is the fallback, the same rule
 * TagLib's typed year()/track() getters apply (taglib-7ru2). The property
 * surface keeps the raw legacy key; only the typed surface resolves it, so a
 * readTags() -> applyTags() round-trip canonicalizes it.
 */
function applyLegacyFallbacks(
  props: PropertyMap,
  tag: Record<string, unknown>,
): void {
  for (const [numeric, raw] of [
    ["year", "date"],
    ["track", "trackNumber"],
  ] as const) {
    if (tag[raw] !== undefined) continue;
    const values = props[LEGACY_SCALAR_KEYS[numeric]];
    if (values === undefined || values.length === 0) continue;
    const n =
      numeric === "year" ? parseYear(values[0]) : parseNumeric(values[0]);
    if (n !== undefined) tag[numeric] = n;
    tag[raw] = values.length === 1 ? values[0] : values;
  }
}

const LEGACY_KEYS: ReadonlySet<string> = new Set(
  Object.values(LEGACY_SCALAR_KEYS),
);

function setTagField(
  tag: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(tag, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Any other text says neither, so the field is left out, as a number that is none is. */
const COMPILATION_VALUES: Readonly<Record<string, boolean | undefined>> = {
  __proto__: null as never,
  1: true,
  true: true,
  yes: true,
  0: false,
  false: false,
  no: false,
};

/** Apply one non-basic property, honoring numeric/tri-state/R128 surfaces. */
function applyExtendedProperty(
  camelKey: string,
  values: string[],
  tag: Record<string, unknown>,
): void {
  if (Object.hasOwn(NUMERIC_FIELDS, camelKey)) {
    const num = parseNumeric(values[0]);
    if (num !== undefined) setTagField(tag, camelKey, num);
  } else if (camelKey === "compilation") {
    // "1" and "0" are what the typed write side emits; other programs write words.
    const flag = COMPILATION_VALUES[values[0].trim().toLowerCase()];
    if (flag !== undefined) setTagField(tag, camelKey, flag);
  } else if (camelKey === "itunesAdvisory") {
    // Content advisory tri-state (taglib-an30), pinned contract:
    // ITUNESADVISORY "1" -> explicit, "2" -> clean, "0" -> unspecified.
    // The raw field stays for unknown values.
    setTagField(tag, camelKey, values);
    if (values[0] === "1") tag.advisory = "explicit";
    else if (values[0] === "2") tag.advisory = "clean";
    else if (values[0] === "0") tag.advisory = "unspecified";
  } else if (camelKey === "r128TrackGain" || camelKey === "r128AlbumGain") {
    // EBU R128 (RFC 7845): the wire value is a signed Q7.8 integer; the typed
    // surface carries the decibel value. Exact inverse of the write conversion
    // (round(dB x 256)), so readTags() -> applyTags() round-trips file-derived
    // values losslessly.
    const raw = parseNumeric(values[0]);
    if (raw !== undefined) setTagField(tag, camelKey, raw / 256);
  } else {
    setTagField(tag, camelKey, values);
  }
}

/** Apply every non-basic PropertyMap entry to the typed tag. */
function applyExtendedProperties(
  props: PropertyMap,
  tag: Record<string, unknown>,
): void {
  for (const [key, values] of Object.entries(props)) {
    if (Object.hasOwn(BASIC_PROPERTY_KEYS, key)) continue;
    if (LEGACY_KEYS.has(key)) continue; // consumed by applyLegacyFallbacks
    if (!values || values.length === 0) continue;
    // camelCase PropertyKeys pass through; ALL_CAPS pass-through keys get mapped
    applyExtendedProperty(fromTagLibKey(key), values, tag);
  }
}

export function mapPropertiesToExtendedTag(props: PropertyMap): ExtendedTag {
  const tag: Record<string, unknown> = {};
  applyBasicProperties(props, tag);
  applyLegacyFallbacks(props, tag);
  applyExtendedProperties(props, tag);
  // Last: a total of its own is the one shown, else the one in the number.
  applyDerivedPairTotals(props, tag);
  return tag;
}
