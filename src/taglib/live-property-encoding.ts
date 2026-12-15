/**
 * Shared property-write encoding for both live backends: the non-MP4 delta
 * (other spellings of an updated field are cleared) and the native MP4
 * written-fields payload (fields + `_mp4ItemNames` / `_mp4WriteKind`).
 */

import { fromTagLibKey, toTagLibKey } from "../constants/properties.ts";
import {
  MP4_ITEM_NAMES_KEY,
  MP4_WRITE_KIND_KEY,
  type MP4PropertyWriteKind,
} from "./mp4-item-names.ts";

/**
 * Write-time directive telling the native property delta that the caller is a
 * typed date edit and may canonicalize a legacy YEAR fallback. A raw DATE
 * property delta never sets it, so omitted keys stay untouched.
 */
export const TYPED_DATE_INTENT_KEY = "_typedDate";

/**
 * Apply one non-MP4 property delta: the named keys change, and every OTHER
 * spelling of an updated field is removed first (taglib-ry0r/7ru2) so an alias
 * cannot survive beside its canonical edit. Untouched fields never ride the
 * message: the C++ side merges the delta into its physical owner.
 */
export function propertyWriteDelta(
  update: Record<string, string[]>,
  rawProperties: Record<string, string[]>,
): Record<string, string[]> {
  const delta: Record<string, string[]> = { ...update };
  const updatedFields = new Set(
    Object.keys(update).map((field) => fromTagLibKey(toTagLibKey(field))),
  );
  // The keys this message already writes, as they will reach the C++ map.
  // A projection spelling that encodes to one of them IS that entry (the
  // projection uses wire keys, the update may use camel ones); emitting a
  // second [] entry would collide and win.
  const writtenKeys = new Set(
    Object.keys(update).map((key) => toTagLibKey(key)),
  );
  for (const key of Object.keys(rawProperties)) {
    if (!updatedFields.has(fromTagLibKey(toTagLibKey(key)))) continue;
    if (writtenKeys.has(toTagLibKey(key))) continue;
    delta[key] = [];
  }
  return delta;
}

/** Build the native MP4 written-fields delta payload for one write kind. */
export function mp4PropertyWriteFields(
  entries: Readonly<Record<string, readonly string[] | undefined>>,
  kind: MP4PropertyWriteKind,
): Record<string, string[]> {
  const fields: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(entries)) {
    if (key === MP4_ITEM_NAMES_KEY) continue;
    // Typed setters and aliases name fields ("track", "year"); the C++
    // primitive takes TagLib wire keys ("TRACKNUMBER", "DATE").
    fields[toTagLibKey(fromTagLibKey(key))] =
      values === undefined ? [] : [...values];
  }
  const names = entries[MP4_ITEM_NAMES_KEY];
  if (names !== undefined && names.length > 0) {
    fields[MP4_ITEM_NAMES_KEY] = [...names];
  }
  fields[MP4_WRITE_KIND_KEY] = [kind];
  return fields;
}
