/**
 * Shared property-key identity and merge boundary for both live adapters.
 *
 * A public property key can arrive camelCase, canonical wire form, or a read
 * alias ("ALBUM ARTIST"). Every spelling of one field resolves to the same
 * canonical wire key here, so reads, single-property writes and multi-key
 * edits all agree on which native keys one field owns.
 */

import { invalidArgument } from "../errors/argument-error.ts";
import {
  asciiUpper,
  canonicalPropertyKey,
  id3v2CommentFor,
  mp4FreeformAtomFor,
  propertyKeyIdentity,
  propertySpellingRank,
  toTagLibKey,
} from "../constants/properties.ts";
import { propertyNotStored, taglibError } from "../errors/base.ts";
import { decodeMessagePack } from "../msgpack/decoder.ts";
import { encodeMessagePack } from "../msgpack/encoder.ts";
import type { PropertyInput, PropertyWriteOptions } from "../types/tags.ts";
import { sameValue } from "../utils/same-value.ts";
import { INTRINSIC_PROPERTIES } from "../utils/tag-mapping-shared.ts";
import { assertStorableString } from "./string-input.ts";

/** Reject a property key the native stores cannot represent safely. */
export function assertValidPropertyKey(key: string): void {
  if (key.length === 0) {
    throw invalidArgument("key", "Property keys cannot be empty", {
      operation: "write",
    });
  }
  assertStorableString(key, `property key ${JSON.stringify(key)}`);
}

/** The values `given` for one field states: a string is one, and "" never is. */
function propertyValueList(key: string, given: unknown): readonly string[] {
  const entries: unknown[] = Array.isArray(given) ? given : [given];
  const values: string[] = [];
  for (const value of entries) {
    if (typeof value !== "string") {
      throw invalidArgument(
        key,
        `The value of a property is a string or a list of strings: got ${value === null ? "null" : typeof value} for ${JSON.stringify(key)}`,
        { operation: "write" },
      );
    }
    assertStorableString(
      value,
      `property value for ${JSON.stringify(key)}`,
      "write several values as separate list entries",
    );
    if (value !== "") values.push(value);
  }
  return values;
}

/**
 * One native patch value: the values, or the values plus the exact place a new value
 * takes, by its MP4 atom and the description of its ID3v2 comment
 * (src/capi/taglib_property_patch.h PropertyEdit).
 */
export type NativePropertyValue =
  | string[]
  | { values: string[]; mp4Atom?: string; id3v2Comment?: string };

/**
 * A native property patch: the edits (canonical wire key to values; an empty
 * list removes). The native layer also removes a field's other spellings from
 * each tag it edits (src/capi/taglib_property_spellings.h).
 */
export type NativePropertyPatch = {
  edits: Record<string, NativePropertyValue>;
  /** Write nothing when a key would be reported as not stored. */
  strict?: true;
  /** Write nothing: only report. */
  check?: true;
};

/** @internal What a handle takes: `leave` has the fields that the map does not write. */
export type PropertyEditOptions = PropertyWriteOptions & {
  leave?: readonly string[];
};

/** Why setProperties() leaves a field of INTRINSIC_PROPERTIES. */
export const OF_OTHER_AUDIO =
  "a map does not bring what a file says about its own audio, setProperty() writes it";

/** What the C++ code did with a patch (src/capi/taglib_property_patch.h). */
type NativePropertyOutcome = { changed: boolean; notStored: string[] };

function setOwnValue(
  map: Record<string, NativePropertyValue>,
  key: string,
  values: NativePropertyValue,
): void {
  Object.defineProperty(map, key, {
    value: values,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** What an update says about one field, and the key it used. */
type FieldEdit = { key: string; values: readonly string[] };

/** A key as the file would spell it: the public name of a field is its standard key. */
function nativeSpelling(key: string): string {
  return asciiUpper(toTagLibKey(key));
}

/**
 * The edit that counts when one update names a field twice: the later one, as
 * in any object spread, except that an empty entry under another spelling
 * ({ ALBUMARTIST: ["A"], "ALBUM ARTIST": [] }) does not erase a value.
 */
function settleFieldEdit(
  earlier: FieldEdit | undefined,
  later: FieldEdit,
): FieldEdit {
  if (earlier === undefined) return later;
  const keepsEarlier =
    later.values.length === 0 &&
    earlier.values.length > 0 &&
    nativeSpelling(earlier.key) !== nativeSpelling(later.key);
  return keepsEarlier ? earlier : later;
}

/** What `update` says about each field it names, by canonical wire key. */
function settledFields(update: PropertyInput): Map<string, FieldEdit> {
  if (typeof update !== "object" || update === null || Array.isArray(update)) {
    throw invalidArgument(
      "properties",
      `A property map is an object of property names and values: got ${Array.isArray(update) ? "a list" : update === null ? "null" : typeof update}`,
      { operation: "write" },
    );
  }
  const fields = new Map<string, FieldEdit>();
  for (const [key, given] of Object.entries(update)) {
    if (given === undefined) continue;
    assertValidPropertyKey(key);
    const values = propertyValueList(key, given);
    const field = canonicalPropertyKey(key);
    fields.set(field, settleFieldEdit(fields.get(field), { key, values }));
  }
  return fields;
}

function nativeValue(
  wireKey: string,
  values: readonly string[],
): NativePropertyValue {
  const mp4Atom = mp4FreeformAtomFor(wireKey);
  const id3v2Comment = id3v2CommentFor(wireKey);
  const hasPlace = mp4Atom !== undefined || id3v2Comment !== undefined;
  if (values.length === 0 || !hasPlace) return [...values];
  return {
    values: [...values],
    ...(mp4Atom !== undefined ? { mp4Atom } : {}),
    ...(id3v2Comment !== undefined ? { id3v2Comment } : {}),
  };
}

function nativePatch(
  fields: ReadonlyMap<string, FieldEdit>,
  strict: boolean,
): NativePropertyPatch {
  const edits: Record<string, NativePropertyValue> = {};
  for (const [target, { values }] of fields) {
    setOwnValue(edits, target, nativeValue(target, values));
  }
  return strict ? { edits, strict } : { edits };
}

/**
 * @internal The patch without its run, for tests of the C++ boundary.
 *
 * Convert a caller's partial property update into the native patch payload:
 * canonical wire keys (an empty list removes). Native
 * C++ applies only these keys, tag by tag, and removes each edited field's
 * other spellings (src/capi/taglib_property_patch.h), so untouched native
 * fields (even valid `----:` keys) are never rewritten.
 */
export function toNativePropertyPatch(
  update: PropertyInput,
): NativePropertyPatch {
  return nativePatch(settledFields(update), false);
}

/**
 * Make a caller's property edit on a file of `format`. `run` hands the encoded patch
 * to a binding and returns its outcome, encoded; one C++ function answers for both
 * (src/capi/taglib_property_patch_decode.h, run_property_patch).
 *
 * `notStored` has the keys no tag of the file holds in full, as the caller wrote
 * them and in that order. In strict mode the edit throws for one, unwritten.
 * A field in `leave` is not written and counts as one of them.
 */
export function runPropertyEdit(
  update: PropertyInput,
  options: PropertyEditOptions | undefined,
  format: () => string,
  run: (patch: Uint8Array) => Uint8Array,
): NativePropertyOutcome {
  const fields = settledFields(update);
  const strict = options?.strict === true;
  const left = new Set(options?.leave);
  const patch = nativePatch(
    new Map([...fields].filter(([field]) => !left.has(field))),
    strict,
  );
  if (strict && left.size > 0) patch.check = true;
  const { changed, notStored } = decodeMessagePack<NativePropertyOutcome>(
    run(encodeMessagePack(patch)),
  );
  const refused = new Set([...left, ...notStored]);
  const keys = [...fields]
    .filter(([field]) => refused.has(field))
    .map(([, { key }]) => key);
  if (strict && keys.length > 0) {
    throw propertyNotStored(
      keys,
      format(),
      left.size > 0 ? [OF_OTHER_AUDIO] : [],
    );
  }
  return { changed, notStored: keys };
}

/**
 * Remove the ID3 tags of a FLAC file. `run` returns the outcome that
 * strip_flac_id3_tags() has (src/capi/taglib_tag_removal.h), encoded: `notStored` has the
 * fields that would be lost, and nothing changed when there are any. Returns whether the
 * file changed.
 */
export function runTagRemoval(
  format: () => string,
  run: () => Uint8Array,
): boolean {
  const { changed, notStored: keys } =
    decodeMessagePack<NativePropertyOutcome>(run());
  if (keys.length > 0) {
    throw taglibError(
      "PROPERTY_NOT_STORED",
      `Only the ID3v2 tag has a value for ${keys.join(", ")}, which TagLib cannot store in a Vorbis comment under that name, so no tag was removed`,
      { keys, format: format() },
      { operation: "write" },
    );
  }
  return changed;
}

/**
 * The fields of `update` that state what another file says about its own audio: such a value
 * is wrong here, so a map does not bring it. One that this file has already is no such
 * value, an empty one removes the field, and setProperty() names a field on purpose.
 */
export function fieldsOfOtherAudio(
  update: PropertyInput,
  native: () => Readonly<Record<string, readonly string[]>>,
): string[] {
  return [...settledFields(update)]
    .filter(
      ([field, { values }]) =>
        values.length > 0 &&
        INTRINSIC_PROPERTIES.includes(field) &&
        !sameValue(values, propertyValuesFor(native(), field)),
    )
    .map(([field]) => field);
}

/**
 * Read one field from the native property map by the same identity and
 * precedence the whole-map projection uses: the canonical spelling wins over
 * aliases, then declared READ_ALIASES order, then map order for unknown keys.
 */
export function propertyValuesFor(
  native: Readonly<Record<string, readonly string[]>>,
  key: string,
): string[] | undefined {
  const canonical = canonicalPropertyKey(key);
  const identity = propertyKeyIdentity(key);
  let bestRank = Number.POSITIVE_INFINITY;
  let bestValues: readonly string[] | undefined;
  for (const [existing, values] of Object.entries(native)) {
    if (propertyKeyIdentity(existing) !== identity) continue;
    const rank = propertySpellingRank(canonical, existing);
    if (rank < bestRank) {
      bestRank = rank;
      bestValues = values;
    }
  }
  return bestValues === undefined ? undefined : [...bestValues];
}
