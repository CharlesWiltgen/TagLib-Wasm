/**
 * Write half of the typed PropertyMap bridge: public field -> property key
 * mapping. Callers submit only the fields they change; the shared handle
 * merge preserves every untouched native spelling.
 */

import { invalidArgument } from "../errors/argument-error.ts";
import {
  isTagLibError,
  propertyNotStored,
  type TagLibError,
} from "../errors/base.ts";
import type { UnsyncedLyrics } from "../constants/complex-properties.ts";
import type { AudioFile } from "../taglib/audio-file-interface.ts";
import type { PropertyMap, PropertyWriteOptions, TagInput } from "../types.ts";
import { legacyKeyRemoval } from "./basic-tag.ts";
import { sameValue } from "./same-value.ts";
import { mapPropertiesToExtendedTag } from "./tag-mapping-read.ts";
import {
  BASIC_FIELDS,
  fieldKind,
  NUMERIC_FIELDS,
} from "./tag-mapping-shared.ts";

/** Typed fields, and raw properties that win over them. */
export interface TagUpdate {
  readonly tags?: Partial<TagInput>;
  readonly properties?: Readonly<Record<string, string[]>>;
}

/**
 * Write `update` as one property edit. Returns what no tag of the file can hold, by
 * the names the caller used and in that order; in strict mode it throws with them.
 * A name that is no tag field ("ALBUM", a misspelling) is one of them.
 */
export function writeTagUpdate(
  file: AudioFile,
  { tags = {}, properties = {} }: TagUpdate,
  options?: PropertyWriteOptions,
): string[] {
  const raw = Object.entries(properties).filter(([, v]) => v !== undefined);
  const rawKeys = new Set(raw.map(([key]) => key));
  const current = file.properties();
  const asRead = fieldsAsRead(tags, current);
  const typed = Object.entries(tagInputEdit(tags, current, asRead)).filter(
    ([key]) => !rawKeys.has(key),
  );
  const asWritten = (keys: readonly string[]) => {
    const refused = new Set(keys);
    const fields = Object.entries(tags)
      .filter(([, value]) => value !== undefined)
      .map(([field]) => field)
      .filter((field) => {
        const key = storedKey(field);
        if (rawKeys.has(key)) return false;
        return isLeftOut(field, tags) ? !asRead.has(field) : refused.has(key);
      });
    return [...fields, ...[...rawKeys].filter((key) => refused.has(key))];
  };
  const unknown = asWritten([]);
  if (options?.strict === true && unknown.length > 0) {
    throw propertyNotStored(unknown, file.getFormat());
  }
  try {
    // Raw entries go last: the later one counts where two name one property.
    const edit = Object.fromEntries([...typed, ...raw]);
    return asWritten(file.setProperties(edit, options));
  } catch (error) {
    if (!isTagLibError(error, "PROPERTY_NOT_STORED")) throw error;
    const { keys, format } = error.details;
    throw propertyNotStored(asWritten(keys), format);
  }
}

/**
 * Whether `field` of `tags` is not written and nothing else tells the caller so. The text
 * of a rating or of chapters needs no telling beside `ratings` or `chapters`, which have
 * methods of their own.
 */
function isLeftOut(field: string, tags: Record<string, unknown>): boolean {
  const kind = fieldKind(field);
  if (kind !== "ratings" && kind !== "chapters") return kind === "unknown";
  const given = tags[kind];
  return !Array.isArray(given) || given.length === 0;
}

export function mergeTagUpdates(
  file: AudioFile,
  tags: Partial<TagInput>,
  options?: PropertyWriteOptions,
): string[] {
  return writeTagUpdate(file, { tags }, options);
}

/** The property a typed field is read from, where its name is another. */
const STORED_KEYS: Readonly<Record<string, string>> = {
  year: "date",
  track: "trackNumber",
  advisory: "itunesAdvisory",
};

const storedKey = (field: string) => STORED_KEYS[field] ?? field;

/** The fields of `tags` that are what readTags() gives for a file of these properties. */
function fieldsAsRead(
  tags: Partial<TagInput>,
  current: PropertyMap,
): ReadonlySet<string> {
  const read = mapPropertiesToExtendedTag(current) as Record<string, unknown>;
  return new Set(
    Object.entries(tags)
      .filter(
        ([field, value]) =>
          Object.hasOwn(read, field) && sameValue(value, read[field]),
      )
      .map(([field]) => field),
  );
}

/**
 * The property edit `tags` makes over the file's `current` properties. A field
 * `asRead` goes as it is stored ("01/02", not
 * the 1 it reads as), which the native layer takes for no edit (ADR-012). Where
 * two fields state one property, the one that changed counts.
 */
function tagInputEdit(
  tags: Partial<TagInput>,
  current: PropertyMap,
  asRead: ReadonlySet<string>,
): PropertyMap {
  const changed: Record<string, unknown> = {};
  const props: Record<string, string[]> = {};
  for (const [field, value] of Object.entries(tags)) {
    if (value === undefined) continue;
    if (!asRead.has(field)) {
      changed[field] = value;
      continue;
    }
    const key = storedKey(field);
    const stored = current[key];
    if (fieldKind(field) === "text" && stored !== undefined) {
      props[key] = stored;
    }
  }
  return { ...props, ...normalizeTagInput(changed) };
}

const wrongType = (field: string, expected: string): TagLibError =>
  invalidArgument(field, `The field ${field} is ${expected}`, {
    operation: "write",
  });

/** A field that is a number, as text. Its text is taken as well. */
function numberText(field: string, value: unknown): string {
  if (typeof value === "string") return value;
  if (Number.isFinite(value)) return String(value);
  throw wrongType(field, "a number");
}

/** Decibels as the number that RFC 7845 stores. */
function r128Text(field: string, value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw wrongType(field, "a number of decibels, or a list of raw values");
  }
  return String(Math.round(value * 256));
}

function bpmText(value: unknown): string {
  const text = numberText("bpm", value).trim();
  if (text === "") return "";
  const bpm = Math.trunc(Number(text));
  if (!Number.isFinite(bpm)) throw wrongType("bpm", "a number");
  return String(bpm);
}

const ADVISORIES: Readonly<Record<string, string[]>> = {
  explicit: ["1"],
  clean: ["2"],
  unspecified: [],
};

function lyricText(lyric: string | UnsyncedLyrics | null): string {
  const text = typeof lyric === "string" ? lyric : lyric?.text;
  if (typeof text !== "string") {
    throw wrongType("lyrics", "a text, or a list of texts or lyrics");
  }
  return text;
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
 * Year/date and the numeric/raw track pair, with raw values winning. Either
 * edit also removes the field's legacy copy (basic-tag.ts LEGACY_SCALAR_KEYS).
 */
function applyDateAndTrack(
  input: Partial<TagInput>,
  props: Record<string, string[]>,
): void {
  if (input.year !== undefined) {
    props.date = [numberText("year", input.year)];
  }
  if (input.date !== undefined) {
    props.date = Array.isArray(input.date) ? input.date : [input.date];
  }
  if (props.date !== undefined) Object.assign(props, legacyKeyRemoval("year"));
  if (input.track !== undefined) {
    props.trackNumber = [numberText("track", input.track)];
  }
  if (input.trackNumber !== undefined) {
    props.trackNumber = Array.isArray(input.trackNumber)
      ? input.trackNumber
      : [input.trackNumber];
  }
  if (props.trackNumber !== undefined) {
    Object.assign(props, legacyKeyRemoval("track"));
  }
}

/** Apply one non-basic input field with its typed-to-wire conversion. */
function applyExtendedField(
  field: string,
  val: unknown,
  props: Record<string, string[]>,
): void {
  if (field === "compilation") {
    if (typeof val !== "boolean") throw wrongType(field, "true or false");
    props[field] = [val ? "1" : "0"];
  } else if (field === "advisory") {
    if (typeof val !== "string" || !Object.hasOwn(ADVISORIES, val)) {
      throw wrongType(field, "explicit, clean or unspecified");
    }
    props.itunesAdvisory = ADVISORIES[val];
  } else if (field === "bpm") {
    props[field] = [bpmText(val)];
  } else if (Object.hasOwn(NUMERIC_FIELDS, field)) {
    props[field] = [numberText(field, val)];
  } else if (field === "r128TrackGain" || field === "r128AlbumGain") {
    props[field] = Array.isArray(val)
      ? (val as string[])
      : [r128Text(field, val)];
  } else if (field === "lyrics" && Array.isArray(val)) {
    props[field] = val.map(lyricText);
  } else {
    // setProperties() refuses what is no text.
    props[field] = typeof val === "string" ? [val] : (val as string[]);
  }
}

/** Apply every non-basic input field. */
function applyExtendedInput(
  input: Partial<TagInput>,
  props: Record<string, string[]>,
): void {
  for (const [field, val] of Object.entries(input)) {
    if (Object.hasOwn(BASIC_FIELDS, field) || val === undefined) continue;
    if (fieldKind(field) !== "text") continue;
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
