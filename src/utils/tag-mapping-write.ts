/**
 * Write half of the typed PropertyMap bridge: public field -> property key
 * mapping and the read-modify-write merge used by partial updates.
 */

import type { AudioFile } from "../taglib/audio-file-interface.ts";
import type { PropertyMap, TagInput } from "../types.ts";
import { BASIC_FIELDS, NUMERIC_FIELDS } from "./tag-mapping-shared.ts";

/**
 * Merge normalized typed tag input into the file's current property map.
 * Empty value arrays stay in the map so the adapter clears that key in the
 * replace-style write it sends to TagLib.
 */
export function mergeTagUpdatesInto(
  currentProps: PropertyMap,
  tags: Partial<TagInput>,
): PropertyMap {
  const merged: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(currentProps)) {
    if (values !== undefined && values.length > 0) merged[key] = [...values];
  }
  for (const [key, values] of Object.entries(normalizeTagInput(tags))) {
    if (values === undefined) continue;
    merged[key] = values;
  }
  return merged;
}

export function mergeTagUpdates(
  file: AudioFile,
  tags: Partial<TagInput>,
): void {
  const current: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(file.properties())) {
    if (values !== undefined && values.length > 0) current[key] = values;
  }
  const lyrics = file.getLyrics().map((lyric) => lyric.text);
  if (lyrics.length > 0) current.lyrics = lyrics;
  file.setProperties(mergeTagUpdatesInto(current, tags));
}

/** Apply the basic text fields. */
function applyBasicInput(
  input: Partial<TagInput>,
  props: Record<string, string[]>,
): void {
  for (const field of [
    "title",
    "artist",
    "album",
    "comment",
    "genre",
  ] as const) {
    const val = input[field];
    if (val === undefined) continue;
    props[field] = Array.isArray(val) ? val : [val];
  }
}

/** Year/date and the numeric/raw track pair, with raw values winning. */
function applyDateAndTrack(
  input: Partial<TagInput>,
  props: Record<string, string[]>,
): void {
  if (input.year !== undefined) {
    props.date = [String(input.year)];
  }
  if (input.date !== undefined) {
    props.date = Array.isArray(input.date) ? input.date : [input.date];
  }
  if (input.track !== undefined) {
    props.trackNumber = [String(input.track)];
  }
  if (input.trackNumber !== undefined) {
    props.trackNumber = Array.isArray(input.trackNumber)
      ? input.trackNumber
      : [input.trackNumber];
  }
}

/** Apply one non-basic input field with its typed-to-wire conversion. */
function applyExtendedField(
  field: string,
  val: unknown,
  props: Record<string, string[]>,
): void {
  if (field === "compilation") {
    props[field] = [val ? "1" : "0"];
  } else if (field === "advisory") {
    if (val === "explicit") props.itunesAdvisory = ["1"];
    else if (val === "clean") props.itunesAdvisory = ["2"];
    else if (val === "unspecified") props.itunesAdvisory = [];
  } else if (field === "bpm") {
    props[field] = [String(Math.trunc(val as number))];
  } else if (Object.hasOwn(NUMERIC_FIELDS, field)) {
    props[field] = [String(val)];
  } else if (field === "r128TrackGain" || field === "r128AlbumGain") {
    props[field] = Array.isArray(val)
      ? (val as string[])
      : [String(Math.round((val as number) * 256))];
  } else if (typeof val === "string") {
    props[field] = [val];
  } else if (Array.isArray(val)) {
    props[field] = val as string[];
  }
}

/** Apply every non-basic input field. */
function applyExtendedInput(
  input: Partial<TagInput>,
  props: Record<string, string[]>,
): void {
  for (const [field, val] of Object.entries(input)) {
    if (Object.hasOwn(BASIC_FIELDS, field) || val === undefined) continue;
    if (field === "extraProperties") continue;
    applyExtendedField(field, val, props);
  }
}

/** Raw "n/total" already carries the total; never emit the derived field too. */
function suppressDerivedTotals(props: Record<string, string[]>): void {
  for (const [rawField, totalField] of [
    ["trackNumber", "totalTracks"],
    ["discNumber", "totalDiscs"],
  ] as const) {
    if (props[rawField]?.[0]?.includes("/")) delete props[totalField];
  }
}

export function normalizeTagInput(input: Partial<TagInput>): PropertyMap {
  const props: Record<string, string[]> = {};
  applyBasicInput(input, props);
  applyDateAndTrack(input, props);
  applyExtendedInput(input, props);
  suppressDerivedTotals(props);
  return props;
}
