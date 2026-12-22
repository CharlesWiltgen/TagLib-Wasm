/**
 * Write half of the typed PropertyMap bridge: public field -> property key
 * mapping. Callers submit only the fields they change; the shared handle
 * merge preserves every untouched native spelling.
 */

import { isTagLibError, propertyNotStored } from "../errors/base.ts";
import type { UnsyncedLyrics } from "../constants/complex-properties.ts";
import type { AudioFile } from "../taglib/audio-file-interface.ts";
import type { PropertyMap, PropertyWriteOptions, TagInput } from "../types.ts";
import { legacyKeyRemoval } from "./basic-tag.ts";
import { sameValue } from "./same-value.ts";
import { mapPropertiesToExtendedTag } from "./tag-mapping-read.ts";
import {
  BASIC_FIELDS,
  isTagField,
  isTextField,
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
        if (!isTagField(field)) return !asRead.has(field);
        return refused.has(key) && !rawKeys.has(key);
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
    if (isTextField(field) && stored !== undefined) {
      props[key] = stored;
    }
  }
  return { ...props, ...normalizeTagInput(changed) };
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
    props.date = [String(input.year)];
  }
  if (input.date !== undefined) {
    props.date = Array.isArray(input.date) ? input.date : [input.date];
  }
  if (props.date !== undefined) Object.assign(props, legacyKeyRemoval("year"));
  if (input.track !== undefined) {
    props.trackNumber = [String(input.track)];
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
  } else if (field === "lyrics" && Array.isArray(val)) {
    props[field] = val.map((lyric: string | UnsyncedLyrics) =>
      typeof lyric === "string" ? lyric : lyric.text,
    );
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
    if (!isTextField(field)) continue;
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
