/**
 * Comprehensive property definitions with metadata for all supported audio metadata fields.
 * This is the single source of truth for all property information including descriptions,
 * types, format support, and format-specific mappings.
 *
 * Keys are camelCase (e.g. "title", "musicbrainzTrackId"). Each entry's `.key` field
 * contains the TagLib ALL_CAPS wire name (e.g. "TITLE", "MUSICBRAINZ_TRACKID").
 *
 * Use `toTagLibKey()` / `fromTagLibKey()` to translate between the two vocabularies.
 */

import { ADDITIONAL_PROPERTIES } from "./additional-properties.ts";
import { BASIC_PROPERTIES } from "./basic-properties.ts";
import { GENERAL_EXTENDED_PROPERTIES } from "./general-extended-properties.ts";
import { SPECIALIZED_PROPERTIES } from "./specialized-properties.ts";

// Combine all properties into a single object.
//
// The explicit intersection annotation is load-bearing (taglib-c76n): tools
// that emit declarations without full spread inference — Deno's declaration
// emitter behind `deno pack`/JSR — wrote `{}` for this const without it, which
// breaks every consumer's `PROPERTIES.<key>` access. `tsc` emits the full
// literal either way; the annotation also makes the file compatible with
// `--isolatedDeclarations`.
export const PROPERTIES: typeof BASIC_PROPERTIES &
  typeof GENERAL_EXTENDED_PROPERTIES &
  typeof SPECIALIZED_PROPERTIES &
  typeof ADDITIONAL_PROPERTIES = {
  ...BASIC_PROPERTIES,
  ...GENERAL_EXTENDED_PROPERTIES,
  ...SPECIALIZED_PROPERTIES,
  ...ADDITIONAL_PROPERTIES,
} as const;

/**
 * Type representing all valid property keys from the PROPERTIES object.
 * This provides TypeScript autocomplete and type safety.
 */
export type PropertyKey = keyof typeof PROPERTIES;

/**
 * Type representing the property value type based on the property definition.
 * Currently all properties are strings, but this allows for future expansion.
 */
export type PropertyValue<K extends PropertyKey> =
  (typeof PROPERTIES)[K]["type"] extends "string"
    ? string
    : (typeof PROPERTIES)[K]["type"] extends "number"
      ? number
      : (typeof PROPERTIES)[K]["type"] extends "boolean"
        ? boolean
        : string;

// Build bidirectional lookup maps from PROPERTIES
const _toTagLib: Record<string, string> = {};
const _fromTagLib: Record<string, string> = {};
for (const [camelKey, meta] of Object.entries(PROPERTIES)) {
  const wireKey = (meta as { key: string }).key;
  _toTagLib[camelKey] = wireKey;
  _fromTagLib[wireKey] = camelKey;
}

// Forward-only aliases: ExtendedTag field names that map to the same wire keys
// as their PropertyMap equivalents. Only added to _toTagLib (not _fromTagLib)
// so that fromTagLibKey("DATE") still returns "date" (the canonical PropertyMap key).
_toTagLib["year"] = "DATE";
_toTagLib["track"] = "TRACKNUMBER";
// Legacy: older C++ binaries sent "disc" instead of "discNumber"
_fromTagLib["disc"] = "discNumber";

// Read-side aliases (taglib-7ru2): legacy/common alternative wire names that
// resolve to the canonical property key. Read surfaces (properties(), the
// WASI decoder, the typed map) present the canonical key; writes through
// setProperties normalize to it too. Canonical keys win when a file carries
// both spellings (see the guard in remapKeysFromTagLib). YEAR is deliberately
// NOT here: DATE-then-YEAR is a fallback, not a rename — YEAR stays raw on the
// property surface (byte-stable round-trips) and is resolved only on the typed
// surface (mapPropertiesToExtendedTag).
const READ_ALIASES: Record<string, string> = {
  "ALBUM ARTIST": "ALBUMARTIST",
  ALBUM_ARTIST: "ALBUMARTIST",
  ORGANIZATION: "LABEL",
  UPC: "BARCODE",
  EAN: "BARCODE",
  GTIN: "BARCODE",
  TOTALTRACKS: "TRACKTOTAL",
  TOTALDISCS: "DISCTOTAL",
  MUSICBRAINZ_ALBUMTYPE: "RELEASETYPE",
  "MusicBrainz Album Type": "RELEASETYPE",
  MUSICBRAINZ_ALBUMSTATUS: "RELEASESTATUS",
  "MusicBrainz Album Status": "RELEASESTATUS",
  CONTENTADVISORY: "ITUNESADVISORY",
  EXPLICIT: "ITUNESADVISORY",
};

// Spellings that name a field other than by its canonical wire key: the read
// aliases above and, below, the read keys of mixed-case MP4 freeform atoms.
const _aliasSpellings = new Set<string>();

for (const [alias, canonical] of Object.entries(READ_ALIASES)) {
  // Never shadow a real wire key: the canonical map is built first.
  if (_fromTagLib[alias] !== undefined) continue;
  _fromTagLib[alias] = _fromTagLib[canonical];
  _aliasSpellings.add(alias);
}

/**
 * Whether `key` is a non-canonical spelling of a known field (ORGANIZATION for
 * LABEL, "ACOUSTID ID" for ACOUSTID_ID): a file may hold it beside, or instead
 * of, the canonical key, and a save must keep it as written unless that field
 * is edited (decision taglib-ry0r).
 */
export function isAliasSpelling(key: string): boolean {
  return _aliasSpellings.has(key);
}

/** Translate a camelCase property key to TagLib's ALL_CAPS wire key. Unknown keys pass through. */
export function toTagLibKey(key: string): string {
  return _toTagLib[key] ?? key;
}

// Wire key -> exact MP4 freeform atom name, for the properties whose atom is a
// `----:com.apple.iTunes:*` freeform atom. TagLib's PropertyMap uppercases every
// key, so writing one of these through the property surface produces
// `REPLAYGAIN_TRACK_GAIN` where the ecosystem expects `replaygain_track_gain`.
// The C++ layer repairs the casing but cannot invent the name of an atom that is
// not yet on disk, so it is sent along on write (taglib-bnhl).
//
// Derived from the PROPERTIES table rather than hand-listed, so a new property
// with a freeform atom mapping is covered automatically. Entries whose atom name
// is already all-uppercase are omitted: nothing can be lost for those.
const _mp4FreeformAtoms: Record<string, string> = {};
for (const meta of Object.values(PROPERTIES)) {
  const { key, mappings } = meta as {
    key: string;
    mappings?: { mp4?: unknown };
  };
  const atom = mappings?.mp4;
  if (typeof atom !== "string" || !atom.startsWith("----:")) continue;
  const bare = atom.slice(atom.lastIndexOf(":") + 1);
  if (bare === bare.toUpperCase()) continue;
  _mp4FreeformAtoms[key] = atom;

  // Writing the atom under its real name changes the key TagLib reports back:
  // "Acoustid Fingerprint" reads as ACOUSTID FINGERPRINT (space), not our
  // ACOUSTID_FINGERPRINT (underscore), so without this alias the typed property
  // would stop resolving — correct on disk, invisible to us. Only added when it
  // does not shadow a real wire key.
  const readKey = bare.toUpperCase();
  const camel = _fromTagLib[key];
  if (camel !== undefined && _fromTagLib[readKey] === undefined) {
    _fromTagLib[readKey] = camel;
    _aliasSpellings.add(readKey);
  }
}

// Standard (non-freeform) MP4 atom name -> TagLib wire key, e.g.
// "trkn" -> "TRACKNUMBER", "©nam" -> "TITLE". WASI routes MP4 items through the
// PropertyMap, so without this a plain atom name has no wire key to resolve to
// and the item operation silently targets nothing (taglib-0piv).
const _mp4AtomToWireKey: Record<string, string> = {};
for (const meta of Object.values(PROPERTIES)) {
  const { key, mappings } = meta as {
    key: string;
    mappings?: { mp4?: unknown };
  };
  const atom = mappings?.mp4;
  if (typeof atom !== "string" || atom.startsWith("----:")) continue;
  // First mapping wins: several properties can name the same atom (`date` and
  // `year` both map to "©day"), and the canonical PropertyMap key is the one
  // registered first in PROPERTIES.
  _mp4AtomToWireKey[atom] ??= key;
}

/**
 * TagLib wire key for a standard MP4 atom name, or `undefined` for a freeform
 * atom or one we do not model.
 */
export function mp4AtomWireKey(atom: string): string | undefined {
  return _mp4AtomToWireKey[atom];
}

/**
 * Exact MP4 atom names for the given TagLib wire keys, for keys backed by a
 * mixed-case freeform atom. Empty when none apply, which is the common case.
 */
export function mp4FreeformAtomNames(wireKeys: Iterable<string>): string[] {
  const names: string[] = [];
  for (const key of wireKeys) {
    const atom = _mp4FreeformAtoms[key];
    if (atom !== undefined) names.push(atom);
  }
  return names;
}

/** Translate a TagLib ALL_CAPS wire key to a camelCase property key. Unknown keys pass through. */
export function fromTagLibKey(key: string): string {
  return _fromTagLib[key] ?? key;
}

/** Remap all keys of an object from TagLib ALL_CAPS to camelCase. */
export function remapKeysFromTagLib<V>(
  obj: Record<string, V>,
): Record<string, V> {
  const result: Record<string, V> = {};
  for (const [key, value] of Object.entries(obj)) {
    // Canonical spelling wins over an alias when both are present. The WASI
    // read sends a known field under its camelCase name, so either form counts.
    const canonical = READ_ALIASES[key];
    if (
      canonical !== undefined &&
      (canonical in obj || fromTagLibKey(canonical) in obj)
    ) {
      continue;
    }
    result[fromTagLibKey(key)] = value;
  }
  return result;
}

// Re-export property types
export type { PropertyMetadata } from "./property-types.ts";
