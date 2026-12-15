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
  canonicalPropertyKey,
  propertyKeyAliases,
  propertyKeyIdentity,
  propertySpellingRank,
} from "../constants/properties.ts";
import { MetadataError } from "../errors.ts";
import { assertWellFormedString } from "./string-input.ts";

/** Reject a property key the native stores cannot represent safely. */
export function assertValidPropertyKey(key: string): void {
  if (key.length === 0) {
    throw new MetadataError("write", "Property keys cannot be empty");
  }
  if (key.includes("\0")) {
    throw new MetadataError(
      "write",
      `Property keys cannot contain embedded NUL bytes. Key: ${JSON.stringify(key)}`,
    );
  }
  assertWellFormedString(key, "property key");
}

/** Validate one field's values before the patch reaches either binding. */
function assertValidPropertyValues(
  key: string,
  values: readonly string[],
): void {
  for (const value of values) {
    assertWellFormedString(value, `property value for ${JSON.stringify(key)}`);
  }
}

function setOwnValue(
  map: Record<string, string[]>,
  key: string,
  values: string[],
): void {
  Object.defineProperty(map, key, {
    value: values,
    enumerable: true,
    configurable: true,
    writable: true,
  });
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
    assertValidPropertyKey(key);
    assertValidPropertyValues(key, values);
    const target = canonicalPropertyKey(key);
    setOwnValue(patch, target, [...values]);
    for (const alias of propertyKeyAliases(target)) {
      if (alias === target) continue;
      setOwnValue(patch, alias, []);
    }
  }
  return patch;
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
