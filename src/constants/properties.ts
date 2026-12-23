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

// Build bidirectional lookup maps from PROPERTIES. Null-prototype records keep
// inherited Object keys ("constructor", "__proto__", ...) out of the tables.
const _toTagLib = Object.create(null) as Record<string, string>;
const _fromTagLib = Object.create(null) as Record<string, string>;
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

for (const [alias, canonical] of Object.entries(READ_ALIASES)) {
  // Never shadow a real wire key: the canonical map is built first.
  const camel = _fromTagLib[canonical];
  if (_fromTagLib[alias] === undefined) _fromTagLib[alias] = camel;
  const upperAlias = asciiUpper(alias);
  if (_fromTagLib[upperAlias] === undefined) _fromTagLib[upperAlias] = camel;
}

/** Translate a camelCase property key to TagLib's ALL_CAPS wire key. Unknown keys pass through. */
export function toTagLibKey(key: string): string {
  return _toTagLib[key] ?? key;
}

/**
 * Resolve any property spelling to its canonical TagLib wire key.
 *
 * Exact public camelCase keys win first, so the forward-only `year`/`track`
 * aliases keep their mapping while raw `YEAR` is not folded into `DATE`.
 * Otherwise the spelling is ASCII-uppercased before wire/alias lookup; unknown
 * keys resolve to their ASCII-uppercased wire spelling.
 */
export function canonicalPropertyKey(key: string): string {
  const publicWire = _toTagLib[key];
  if (publicWire !== undefined) return publicWire;
  const exactCamel = _fromTagLib[key];
  if (exactCamel !== undefined) {
    return _toTagLib[exactCamel] ?? asciiUpper(key);
  }
  const upper = asciiUpper(key);
  const camel = _fromTagLib[upper];
  if (camel !== undefined) return _toTagLib[camel] ?? upper;
  return upper;
}

/** Case-folded field identity shared by reads, patches, and alias registration. */
export function propertyKeyIdentity(key: string): string {
  return asciiUpper(canonicalPropertyKey(key));
}

/** ASCII-only uppercase, matching TagLib::String::upper(). */
export function asciiUpper(value: string): string {
  let result = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    result +=
      code >= 97 && code <= 122 ? String.fromCharCode(code - 32) : value[i];
  }
  return result;
}

// Read-side aliases for mixed-case MP4 freeform atom names. TagLib's
// PropertyMap uppercases the key it reports ("Acoustid Fingerprint" reads as
// "ACOUSTID FINGERPRINT" / "ACOUSTID ID"), so without this alias the typed
// properties would stop resolving. Only added when it does not shadow a real
// wire key.
for (const meta of Object.values(PROPERTIES)) {
  const { key, mappings } = meta as {
    key: string;
    mappings?: { mp4?: unknown };
  };
  const atom = mappings?.mp4;
  if (typeof atom !== "string" || !atom.startsWith("----:")) continue;
  const bare = atom.slice(atom.lastIndexOf(":") + 1);
  const readKey = bare.toUpperCase();
  const camel = _fromTagLib[key];
  if (camel !== undefined && _fromTagLib[readKey] === undefined) {
    _fromTagLib[readKey] = camel;
  }
}

// The exact MP4 freeform atom each wire key's new value takes. TagLib's
// ItemFactory spells most of them itself; this table is the owner of the
// spellings it does not know (Apple's iTunNORM, iTunSMPB), and the native
// writer uses an existing atom's spelling first.
const _mp4AtomByWireKey = Object.create(null) as Record<string, string>;
for (const meta of Object.values(PROPERTIES)) {
  const { key, mappings } = meta as {
    key: string;
    mappings?: { mp4?: unknown };
  };
  const atom = mappings?.mp4;
  if (typeof atom === "string" && atom.startsWith("----:")) {
    _mp4AtomByWireKey[key] = atom;
  }
}

// The fields that ID3v2 keeps in a comment with a description of its own (Apple's
// iTunNORM and iTunSMPB). TagLib reads such a comment as "COMMENT:ITUNNORM", so that is
// another spelling of the field.
const _id3v2CommentByWireKey = Object.create(null) as Record<string, string>;
for (const [camel, meta] of Object.entries(PROPERTIES)) {
  const { key, mappings } = meta as {
    key: string;
    mappings?: { id3v2?: { frame: string; description?: string } };
  };
  const description = mappings?.id3v2?.description;
  if (mappings?.id3v2?.frame !== "COMM" || description === undefined) continue;
  _id3v2CommentByWireKey[key] = description;
  _fromTagLib[`COMMENT:${asciiUpper(description)}`] = camel;
}

/** The description of the ID3v2 comment that holds `wireKey`, if it is kept in one. */
export function id3v2CommentFor(wireKey: string): string | undefined {
  return _id3v2CommentByWireKey[wireKey];
}

/** The exact `----:mean:name` MP4 atom a new value of \`wireKey\` takes, if declared. */
export function mp4FreeformAtomFor(wireKey: string): string | undefined {
  return _mp4AtomByWireKey[wireKey];
}

/** Translate a TagLib ALL_CAPS wire key to a camelCase property key. Unknown keys pass through. */
export function fromTagLibKey(key: string): string {
  const exact = _fromTagLib[key];
  if (exact !== undefined) return exact;
  return _fromTagLib[asciiUpper(key)] ?? key;
}

const _spellingsByIdentity = Object.create(null) as Record<string, string[]>;
function registerSpelling(spelling: string): void {
  const identity = propertyKeyIdentity(spelling);
  // Native PropertyMap keys are ASCII-uppercased. Keep only a spelling whose
  // own uppercased form resolves to the same identity, so a removal entry can
  // never hit an unrelated native field (for example YEAR when editing DATE).
  const wire = asciiUpper(spelling);
  if (propertyKeyIdentity(wire) !== identity) return;
  const list = (_spellingsByIdentity[identity] ??= []);
  if (!list.includes(wire)) list.push(wire);
}
for (const spelling of Object.keys(_fromTagLib)) registerSpelling(spelling);
for (const [camel, wire] of Object.entries(_toTagLib)) {
  registerSpelling(camel);
  registerSpelling(wire);
}

/** Safe ASCII-uppercased native spellings that resolve to the same field as key. */
export function propertyKeyAliases(key: string): string[] {
  return [...(_spellingsByIdentity[propertyKeyIdentity(key)] ?? [])];
}

/**
 * Every field with more than one native spelling, each list starting with the
 * canonical wire key ({@link propertySpellingRank} order). A loaded module is
 * given it (src/runtime/property-spellings.ts), so that the native layer finds
 * a field under any of its spellings when it compares a file's tags and when it
 * edits them.
 */
export const PROPERTY_SPELLINGS: Readonly<Record<string, readonly string[]>> =
  Object.freeze(
    Object.fromEntries(
      Object.entries(_spellingsByIdentity)
        .filter(([, spellings]) => spellings.length > 1)
        .map(([identity, spellings]) => [
          identity,
          Object.freeze([...spellings]),
        ]),
    ),
  );

/**
 * Deterministic rank of one spelling within a property field: the canonical
 * wire spelling ranks first, then the declared READ_ALIASES order. Unknown
 * keys rank last so a known identity always wins.
 */
export function propertySpellingRank(
  identity: string,
  spelling: string,
): number {
  const index = propertyKeyAliases(identity).indexOf(asciiUpper(spelling));
  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
}

/** Remap all keys of an object from TagLib ALL_CAPS to camelCase. */
export function remapKeysFromTagLib<V>(
  obj: Record<string, V>,
): Record<string, V> {
  const result: Record<string, V> = {};
  const ranks = Object.create(null) as Record<string, number>;
  for (const [key, value] of Object.entries(obj)) {
    const outKey = fromTagLibKey(key);
    const rank = propertySpellingRank(outKey, key);
    if (!Object.hasOwn(result, outKey) || rank < ranks[outKey]) {
      Object.defineProperty(result, outKey, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      ranks[outKey] = rank;
    }
  }
  return result;
}

// Re-export property types
export type { PropertyMetadata } from "./property-types.ts";
