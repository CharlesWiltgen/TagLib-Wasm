/**
 * Shared property-key identity and merge boundary for both live adapters.
 *
 * A public property key can arrive camelCase, canonical wire form, or a read
 * alias ("ALBUM ARTIST"). Every spelling of one field resolves to the same
 * canonical wire key here, so reads, single-property writes and multi-key
 * edits all agree on which native keys one field owns.
 */

import {
  canonicalPropertyKey,
  mp4FreeformAtomFor,
  PROPERTY_SPELLINGS,
  propertyKeyIdentity,
  propertySpellingRank,
} from "../constants/properties.ts";
import { MetadataError } from "../errors.ts";
import { encodePropertyMap } from "../msgpack/encoder.ts";
import { assertStorableString } from "./string-input.ts";

/** Reject a property key the native stores cannot represent safely. */
export function assertValidPropertyKey(key: string): void {
  if (key.length === 0) {
    throw new MetadataError("write", "Property keys cannot be empty");
  }
  assertStorableString(key, `property key ${JSON.stringify(key)}`);
}

/** Validate one field's values before the patch reaches either binding. */
function assertValidPropertyValues(
  key: string,
  values: readonly string[],
): void {
  for (const value of values) {
    assertStorableString(
      value,
      `property value for ${JSON.stringify(key)}`,
      "write several values as separate list entries",
    );
  }
}

/**
 * One native patch value: the values, or the values plus the exact MP4 atom
 * a new value takes (src/capi/taglib_property_patch.h PropertyEdit::mp4Atom).
 */
export type NativePropertyValue =
  | string[]
  | { values: string[]; mp4Atom: string };

/**
 * A native property patch: the edits (canonical wire key to values; an empty
 * list removes) and every field's spellings (PROPERTY_SPELLINGS), with which
 * the native layer removes a field's other spellings from each tag it edits
 * (src/capi/taglib_property_spellings.h).
 */
export type NativePropertyPatch = {
  edits: Record<string, NativePropertyValue>;
  spellings: Readonly<Record<string, readonly string[]>>;
};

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

/** What an update says about one field, and the spelling it used. */
type FieldEdit = { spelling: string; values: readonly string[] };

/**
 * Which of two edits of one field (ALBUMARTIST and "ALBUM ARTIST" in one
 * update) counts, whatever their order: a value over a removal, then the
 * spelling a read prefers. Between equals the later one wins.
 */
function settleFieldEdit(
  field: string,
  earlier: FieldEdit | undefined,
  later: FieldEdit,
): FieldEdit {
  if (earlier === undefined) return later;
  const removes = (edit: FieldEdit) => edit.values.length === 0;
  if (removes(earlier) !== removes(later)) {
    return removes(earlier) ? later : earlier;
  }
  const rank = (edit: FieldEdit) => propertySpellingRank(field, edit.spelling);
  return rank(earlier) < rank(later) ? earlier : later;
}

/**
 * Convert a caller's partial property update into the native patch payload:
 * canonical wire keys (an empty list removes) and the spellings table. Native
 * C++ applies only these keys, tag by tag, and removes each edited field's
 * other spellings (src/capi/taglib_property_patch.h), so untouched native
 * fields (even valid `----:` keys) are never rewritten.
 */
export function toNativePropertyPatch(
  update: Readonly<Record<string, readonly string[] | undefined>>,
): NativePropertyPatch {
  const fields = new Map<string, FieldEdit>();
  for (const [spelling, values] of Object.entries(update)) {
    if (values === undefined) continue;
    assertValidPropertyKey(spelling);
    assertValidPropertyValues(spelling, values);
    const field = canonicalPropertyKey(spelling);
    fields.set(
      field,
      settleFieldEdit(field, fields.get(field), { spelling, values }),
    );
  }
  const edits: Record<string, NativePropertyValue> = {};
  for (const [target, { values }] of fields) {
    const mp4Atom = values.length > 0 ? mp4FreeformAtomFor(target) : undefined;
    setOwnValue(
      edits,
      target,
      mp4Atom === undefined ? [...values] : { values: [...values], mp4Atom },
    );
  }
  return { edits, spellings: PROPERTY_SPELLINGS };
}

/**
 * The bytes both bindings take for a property update: the native patch
 * (toNativePropertyPatch), MessagePack-encoded. Decoded by one C++ decoder
 * (src/capi/taglib_property_patch_decode.h) on either backend.
 */
export function encodeNativePropertyPatch(
  update: Readonly<Record<string, readonly string[] | undefined>>,
): Uint8Array {
  return encodePropertyMap(toNativePropertyPatch(update));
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
