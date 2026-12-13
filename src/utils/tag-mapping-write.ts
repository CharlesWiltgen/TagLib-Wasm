/**
 * Write half of the typed PropertyMap bridge (taglib-saq6 split): TagInput
 * normalization.
 *
 * Numeric provenance is preserved (plan §F1): a raw `trackNumber` stays the
 * raw component and a typed `track` stays the typed numerator under the
 * synthetic `track` key. No layer here reads the file or folds a pair — the
 * handle stages the components and the owning writer resolves them at save.
 */

import type { AudioFile } from "../taglib/audio-file-interface.ts";
import type { PropertyMap, TagInput } from "../types.ts";
import { BASIC_FIELDS, NUMERIC_FIELDS } from "./tag-mapping-shared.ts";

/**
 * The property changes typed tag input makes. Only the changes: setProperties
 * merges on both backends, and re-sending an untouched field rewrites it under
 * its canonical spelling, which deleted an alias such as ORGANIZATION or EAN
 * (decision taglib-ry0r).
 */
export function mergeTagUpdatesInto(tags: Partial<TagInput>): PropertyMap {
  const newProps = normalizeTagInput(tags);
  // The typed surface resolves the DATE-then-YEAR fallback (taglib-7ru2);
  // writing the canonical date back must not leave the legacy YEAR field
  // behind — same "authoritative incoming value" rule as before. An empty
  // list is the explicit clear (taglib-nc5).
  if (newProps.date !== undefined || newProps.year !== undefined) {
    newProps.YEAR = [];
  }
  return newProps;
}

export function mergeTagUpdates(
  file: AudioFile,
  tags: Partial<TagInput>,
): void {
  file.setProperties(mergeTagUpdatesInto(tags));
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

/**
 * Year/date and the numeric/raw track pair with explicit provenance.
 *
 * One-shot `TagInput` values are LITERAL: `year: 0` and `track: 0` become
 * DATE "0" and typed numerator "0", and `""` becomes a literal empty value —
 * never an implicit clear. The deliberate clear paths are the typed setters
 * (`setYear(0)` / `setTrack(0)`) and an explicit empty property list. A raw
 * `trackNumber` wins over the typed `track` when both are supplied.
 */
function applyDateAndTrack(
  input: Partial<TagInput>,
  props: Record<string, string[]>,
): void {
  if (input.year !== undefined) props.date = [String(input.year)];
  // `date` carries full precision and wins over the numeric `year`.
  if (input.date !== undefined) {
    props.date = Array.isArray(input.date) ? input.date : [input.date];
  }
  if (input.track !== undefined) {
    props.track = [String(input.track)];
  }
  // A one-shot typed disc number keeps its NUMERATOR provenance under the
  // synthetic `disc` key; the raw property spelling DISCNUMBER would otherwise
  // replace the pair instead of inheriting an existing denominator (review
  // Important A3/F1).
  if (input.discNumber !== undefined) {
    props.disc = [String(input.discNumber)];
  }
  // The raw string ("03", "3/12") wins over the typed number and keeps its
  // raw provenance.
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
    // Tri-state -> ITUNESADVISORY (taglib-an30): "unspecified" is an explicit
    // clear via the empty-list semantics (taglib-nc5).
    if (val === "explicit") props.itunesAdvisory = ["1"];
    else if (val === "clean") props.itunesAdvisory = ["2"];
    else if (val === "unspecified") props.itunesAdvisory = [];
  } else if (field === "bpm") {
    // The typed surface treats BPM as an integer: the read side narrows any
    // wire value to its leading integer, so truncate toward zero here. The raw
    // wire surface is untouched (taglib-ory8).
    props[field] = [String(Math.trunc(val as number))];
  } else if (Object.hasOwn(NUMERIC_FIELDS, field)) {
    if (field !== "discNumber") props[field] = [String(val)];
  } else if (field === "r128TrackGain" || field === "r128AlbumGain") {
    // A number is decibels -> Q7.8; a string[] is the raw wire integer.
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
    // Read-only output of includeProperties (taglib-3s1f): a readTags() ->
    // applyTags() round-trip must not invent an EXTRAPROPERTIES wire key.
    if (field === "extraProperties") continue;
    applyExtendedField(field, val, props);
  }
}

export function normalizeTagInput(input: Partial<TagInput>): PropertyMap {
  const props: Record<string, string[]> = {};
  applyBasicInput(input, props);
  applyDateAndTrack(input, props);
  applyExtendedInput(input, props);
  return props;
}
