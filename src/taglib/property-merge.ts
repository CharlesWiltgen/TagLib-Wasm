/**
 * Shared property-key identity and merge boundary for both live adapters.
 *
 * A public property key can arrive camelCase, canonical wire form, or a read
 * alias ("ALBUM ARTIST"). Every spelling of one field resolves to the same
 * canonical wire key here, so reads, single-property writes and the
 * read-modify-write merge used by replace-style TagLib::File::setProperties
 * all agree on which native keys one field owns.
 */

import {
  asciiUpper,
  fromTagLibKey,
  propertyKeyAliases,
  toTagLibKey,
} from "../constants/properties.ts";

/** Canonical wire spelling for a public, alias, or wire property key. */
export function canonicalPropertyKey(key: string): string {
  return toTagLibKey(fromTagLibKey(key));
}

/** ASCII case-folded identity shared by every spelling of a property field. */
function fieldIdentity(key: string): string {
  return asciiUpper(canonicalPropertyKey(key));
}

/**
 * Convert a caller's partial property update into the native patch payload:
 * canonical wire keys (an empty list removes) plus empty-list removals for
 * every other safe alias spelling of an edited field. Native C++ applies this
 * against the live File::properties() map, so untouched native fields (even
 * valid `----:` keys) survive the format's replace-style setProperties().
 */
export function toNativePropertyPatch(
  update: Readonly<Record<string, readonly string[] | undefined>>,
): Record<string, string[]> {
  const patch: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(update)) {
    if (values === undefined) continue;
    const target = canonicalPropertyKey(key);
    const identity = asciiUpper(target);
    patch[target] = [...values];
    for (const alias of propertyKeyAliases(target)) {
      if (asciiUpper(alias) === identity) continue;
      patch[alias] = [];
    }
  }
  return patch;
}

/**
 * Read one field from the native property map by the same identity the write
 * path uses. The canonical native spelling wins over an alias when both exist.
 */
export function propertyValuesFor(
  native: Readonly<Record<string, readonly string[]>>,
  key: string,
): string[] | undefined {
  const canonical = asciiUpper(canonicalPropertyKey(key));
  let alias: string[] | undefined;
  for (const [existing, values] of Object.entries(native)) {
    if (fieldIdentity(existing) !== canonical) continue;
    if (asciiUpper(existing) === canonical) return [...values];
    alias ??= [...values];
  }
  return alias;
}
