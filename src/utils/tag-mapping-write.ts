/**
 * Write half of the typed PropertyMap bridge: public field -> property key
 * mapping. Callers submit only the fields they change; the shared handle
 * merge preserves every untouched native spelling.
 */

import { invalidArgument } from "../errors/argument-error.ts";
import { propertyNotStored, type TagLibError } from "../errors/base.ts";
import {
  canonicalPropertyKey,
  fromTagLibKey,
} from "../constants/properties.ts";
import type { UnsyncedLyrics } from "../constants/complex-properties.ts";
import type { AudioFile } from "../taglib/audio-file-interface.ts";
import type {
  PropertyMap,
  PropertyWriteOptions,
  TagInput,
  TagWriteResult,
} from "../types.ts";
import { legacyKeyRemoval } from "./basic-tag.ts";
import { sameValue } from "./same-value.ts";
import {
  mapPropertiesToExtendedTag,
  NUMBERS_WITH_TOTAL,
} from "./tag-mapping-read.ts";
import {
  fieldMeantBy,
  INTRINSIC_PROPERTIES,
  type ResolvedField,
  resolveField,
} from "./tag-mapping-shared.ts";

/** Typed fields, and raw properties that win over them. */
export interface TagUpdate {
  readonly tags?: Partial<TagInput>;
  readonly properties?: Readonly<Record<string, string[]>>;
}

/** One field that the caller gave, and what it stands for. */
interface GivenField extends ResolvedField {
  readonly field: string;
  readonly value: unknown;
  /** Whether it is what readTags() gives for the file, so no edit. */
  readonly isAsRead: boolean;
}

/**
 * Write `update` as one property edit. `notStored` has what the file does not have afterwards,
 * by the names the caller used and in that order: what no tag of it can hold, a name that
 * is no tag field ("ALBUM", a misspelling), and a field that loses against another one of
 * its property (a year beside a date of another year). In strict mode it throws with them
 * instead, and `file` must be dropped, for it has the edit. `leftOut` has the fields that
 * say something about the audio of another file.
 */
export function writeTagUpdate(
  file: AudioFile,
  { tags = {}, properties = {} }: TagUpdate,
  options?: PropertyWriteOptions,
): TagWriteResult {
  const raw = Object.entries(properties).filter(([, v]) => v !== undefined);
  const rawProperties = new Set(raw.map(([key]) => canonicalPropertyKey(key)));
  const fields = givenFields(tags, file.properties()).filter(
    ({ property }) => !rawProperties.has(property),
  );
  const edited = fields.filter((f) => !f.isAsRead);
  const changed = normalizeTagInput(inputOf(edited));
  const typed = {
    ...normalizeTagInput(
      inputOf(totalsToKeep([...Object.entries(changed), ...raw], fields)),
    ),
    ...changed,
  };
  const result = file.setProperties({ ...typed, ...Object.fromEntries(raw) });
  const refused = new Set(result.notStored);
  const written = mapPropertiesToExtendedTag(typed) as Record<string, unknown>;
  const refusedProperties = new Set([...refused].map(canonicalPropertyKey));
  const isLost = ({ field, value, property, kind }: GivenField): boolean => {
    if (kind !== "text") return !isToldElsewhere(kind, tags);
    return (
      refusedProperties.has(property) ||
      (isOtherForm(field) && stated(value) !== stated(written[field]))
    );
  };
  const lost = edited.filter(isLost);
  const notStored = [
    ...lost.map(({ field }) => field),
    ...raw.map(([key]) => key).filter((key) => refused.has(key)),
  ];
  if (options?.strict === true && notStored.length > 0) {
    const reasons = lost
      .filter(({ property }) => !refusedProperties.has(property))
      .map(reasonOf);
    throw propertyNotStored(notStored, file.getFormat(), reasons);
  }
  const leftOut = edited
    .filter(({ property }) => INTRINSIC_PROPERTIES.includes(property))
    .filter(({ field, value }) => !isAbsence(value) || file.getProperty(field))
    .map(({ field }) => field);
  return { notStored, leftOut: [...leftOut, ...result.leftOut] };
}

const isAbsence = (value: unknown): boolean =>
  value === "" || (Array.isArray(value) && !value.some(Boolean));

const inputOf = (fields: readonly GivenField[]): Partial<TagInput> =>
  Object.fromEntries(fields.map(({ field, value }) => [field, value]));

/**
 * The totals given beside a number that one of `edits` removes. A file can store both as
 * one, so the total would go with the number, though the caller says that there is one.
 */
function totalsToKeep(
  edits: readonly (readonly [property: string, values: unknown])[],
  fields: readonly GivenField[],
): GivenField[] {
  const removed = new Set(
    edits
      .filter(([, values]) => Array.isArray(values) && !values.some(Boolean))
      .map(([property]) => canonicalPropertyKey(property)),
  );
  const totals: string[] = NUMBERS_WITH_TOTAL.filter(([number]) =>
    removed.has(canonicalPropertyKey(number)),
  ).map(([, total]) => total);
  return fields.filter((f) => totals.includes(f.field));
}

function givenFields(
  tags: Partial<TagInput>,
  current: PropertyMap,
): GivenField[] {
  const read = mapPropertiesToExtendedTag(current) as Record<string, unknown>;
  return Object.entries(tags)
    .filter(([, value]) => value !== undefined)
    .map(([field, value]) => ({
      ...resolveField(field),
      field,
      value,
      isAsRead: Object.hasOwn(read, field) && sameValue(value, read[field]),
    }));
}

/** What a year, a track number or an advisory says: "" for none, and a number as text. */
function stated(value: unknown): unknown {
  if (value === undefined || value === 0 || value === "unspecified") return "";
  return typeof value === "number" ? String(value) : value;
}

/** What is wrong with a field that no tag refused. */
function reasonOf({ field, kind }: GivenField): string {
  if (kind === "ratings" || kind === "chapters") {
    return `${field} states ${kind} as text, which only setProperty() writes`;
  }
  if (kind === "text") {
    return `${field} differs from ${propertyName(field)}, which counts`;
  }
  const meant = fieldMeantBy(field);
  return meant === undefined
    ? `${field} is no tag field`
    : `${field} is named ${meant} here`;
}

/**
 * Whether a caller knows without a report that a field of this kind is not written. The
 * text of a rating or of chapters needs none beside `ratings` or `chapters`, which have
 * methods of their own.
 */
function isToldElsewhere(
  kind: Exclude<ResolvedField["kind"], "text">,
  tags: Record<string, unknown>,
): boolean {
  if (kind !== "ratings" && kind !== "chapters") return kind === "elsewhere";
  const given = tags[kind];
  return Array.isArray(given) && given.length > 0;
}

export function mergeTagUpdates(
  file: AudioFile,
  tags: Partial<TagInput>,
  options?: PropertyWriteOptions,
): TagWriteResult {
  return writeTagUpdate(file, { tags }, options);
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

const numberValue = (field: string, value: unknown) => [
  numberText(field, value),
];

/** 0 says that there is none, as in the setters of a year and a track. */
const numberOrNone = (field: string, value: unknown) =>
  value === 0 ? [] : numberValue(field, value);

const r128Value = (field: string, value: unknown) =>
  Array.isArray(value) ? (value as string[]) : [r128Text(field, value)];

/** The fields that are not given as text, or not only. */
const CONVERSIONS: Readonly<
  Record<string, (field: string, value: unknown) => string[]>
> = {
  year: numberOrNone,
  track: numberOrNone,
  discNumber: numberValue,
  totalTracks: numberValue,
  totalDiscs: numberValue,
  bpm: (_field, value) => [bpmText(value)],
  r128TrackGain: r128Value,
  r128AlbumGain: r128Value,
  compilation(field, value) {
    if (typeof value !== "boolean") throw wrongType(field, "true or false");
    return [value ? "1" : "0"];
  },
  advisory(field, value) {
    if (typeof value !== "string" || !Object.hasOwn(ADVISORIES, value)) {
      throw wrongType(field, "explicit, clean or unspecified");
    }
    return ADVISORIES[value];
  },
  lyrics: (_field, value) =>
    Array.isArray(value) ? value.map(lyricText) : textValue(value),
};

/** setProperties() refuses what is no text. */
const textValue = (value: unknown): string[] =>
  typeof value === "string" ? [value] : (value as string[]);

/** The name of a property in a property map. */
const propertyName = (field: string) =>
  fromTagLibKey(resolveField(field).property);

/** Whether `field` is another form of a property, as year is of date. */
const isOtherForm = (field: string) => propertyName(field) !== field;

/**
 * The property edit that `input` makes. Where it has a property and another form of it,
 * the property itself counts: a date says more than a year. An edit of the date or the
 * track also removes its old copy (basic-tag.ts LEGACY_SCALAR_KEYS).
 */
export function normalizeTagInput(input: Partial<TagInput>): PropertyMap {
  const props: Record<string, string[]> = {};
  const given = Object.entries(input).filter(
    ([field, value]) =>
      value !== undefined && resolveField(field).kind === "text",
  );
  const forms = given.filter(([field]) => isOtherForm(field));
  const properties = given.filter(([field]) => !isOtherForm(field));
  for (const [field, value] of [...forms, ...properties]) {
    const convert = Object.hasOwn(CONVERSIONS, field)
      ? CONVERSIONS[field]
      : undefined;
    props[propertyName(field)] = convert?.(field, value) ?? textValue(value);
  }
  if (props.date !== undefined) Object.assign(props, legacyKeyRemoval("year"));
  if (props.trackNumber !== undefined) {
    Object.assign(props, legacyKeyRemoval("track"));
  }
  return props;
}
