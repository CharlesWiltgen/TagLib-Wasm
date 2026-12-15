/**
 * Shared property-key identity and merge boundary for both live adapters.
 *
 * A public property key can arrive camelCase, canonical wire form, or a read
 * alias ("ALBUM ARTIST"). Every spelling of one field resolves to the same
 * canonical wire key here, so reads, single-property writes and the
 * read-modify-write merge used by replace-style TagLib::File::setProperties
 * all agree on which native keys one field owns.
 */

import { fromTagLibKey, toTagLibKey } from "../constants/properties.ts";

/** Canonical wire spelling for a public, alias, or wire property key. */
export function canonicalPropertyKey(key: string): string {
  return toTagLibKey(fromTagLibKey(key));
}

/** Case-folded identity shared by every spelling of a property field. */
function fieldIdentity(key: string): string {
  return canonicalPropertyKey(key).toUpperCase();
}

/**
 * Merge a caller's partial update into the live native property map.
 *
 * Untouched native keys keep their own wire spelling. Editing a field
 * removes every native spelling of that field (including read aliases such
 * as "ALBUM ARTIST" for albumArtist) before writing the canonical spelling;
 * an empty array removes the field without adding a key.
 */
export function mergePropertyUpdate(
  native: Readonly<Record<string, readonly string[]>>,
  update: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  const merged: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(native)) {
    merged[key] = [...values];
  }
  for (const [key, values] of Object.entries(update)) {
    if (values === undefined) continue;
    const target = canonicalPropertyKey(key);
    const identity = target.toUpperCase();
    for (const existing of Object.keys(merged)) {
      if (fieldIdentity(existing) === identity) delete merged[existing];
    }
    if (values.length > 0) merged[target] = [...values];
  }
  return merged;
}

/**
 * True when a single-property write can go through the backend's native
 * one-key path without leaving another spelling of the same field beside it.
 */
export function canUseNativeSinglePropertyWrite(
  native: Readonly<Record<string, readonly string[]>>,
  key: string,
): boolean {
  const target = canonicalPropertyKey(key);
  const identity = target.toUpperCase();
  for (const existing of Object.keys(native)) {
    if (existing !== target && fieldIdentity(existing) === identity)
      return false;
  }
  return true;
}

/**
 * Read one field from the native property map by the same identity the write
 * path uses. The canonical native spelling wins over an alias when both exist.
 */
export function propertyValuesFor(
  native: Readonly<Record<string, readonly string[]>>,
  key: string,
): string[] | undefined {
  const canonical = canonicalPropertyKey(key).toUpperCase();
  let alias: string[] | undefined;
  for (const [existing, values] of Object.entries(native)) {
    if (fieldIdentity(existing) !== canonical) continue;
    if (existing.toUpperCase() === canonical) return [...values];
    alias ??= [...values];
  }
  return alias;
}
