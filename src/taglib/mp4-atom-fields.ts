/**
 * MP4 atom ownership, derived from TagLib (ADR-010 decision 7).
 *
 * `MP4_ATOM_PROPERTY` is the full protected `namePropertyMap()`: 40 standard
 * 4CCs + 32 explicit freeform names, NOT `mp4AtomWireKey`/PROPERTIES. A
 * freeform atom is owned only through TagLib's rebuilt name (or its ASCII
 * upper twin) or a taglib-ry0r alias; typed atoms are never owned.
 */

import {
  fromTagLibKey,
  isAliasSpelling,
  PROPERTIES,
  toTagLibKey,
} from "../constants/properties.ts";

export const MP4_FREEFORM_PREFIX = "----:com.apple.iTunes:";

/** TagLib's `namePropertyMap()`: every atom it maps to a property key. */
export const MP4_ATOM_PROPERTY: ReadonlyMap<string, string> = new Map<
  string,
  string
>([
  ["©nam", "TITLE"],
  ["©ART", "ARTIST"],
  ["©alb", "ALBUM"],
  ["©cmt", "COMMENT"],
  ["©gen", "GENRE"],
  ["©day", "DATE"],
  ["©wrt", "COMPOSER"],
  ["©grp", "GROUPING"],
  ["aART", "ALBUMARTIST"],
  ["trkn", "TRACKNUMBER"],
  ["disk", "DISCNUMBER"],
  ["cpil", "COMPILATION"],
  ["tmpo", "BPM"],
  ["cprt", "COPYRIGHT"],
  ["©lyr", "LYRICS"],
  ["©too", "ENCODING"],
  ["©enc", "ENCODEDBY"],
  ["soal", "ALBUMSORT"],
  ["soaa", "ALBUMARTISTSORT"],
  ["soar", "ARTISTSORT"],
  ["sonm", "TITLESORT"],
  ["soco", "COMPOSERSORT"],
  ["sosn", "SHOWSORT"],
  ["shwm", "SHOWWORKMOVEMENT"],
  ["pgap", "GAPLESSPLAYBACK"],
  ["pcst", "PODCAST"],
  ["catg", "PODCASTCATEGORY"],
  ["desc", "PODCASTDESC"],
  ["egid", "PODCASTID"],
  ["purl", "PODCASTURL"],
  ["tves", "TVEPISODE"],
  ["tven", "TVEPISODEID"],
  ["tvnn", "TVNETWORK"],
  ["tvsn", "TVSEASON"],
  ["tvsh", "TVSHOW"],
  ["©wrk", "WORK"],
  ["©mvn", "MOVEMENTNAME"],
  ["©mvi", "MOVEMENTNUMBER"],
  ["©mvc", "MOVEMENTCOUNT"],
  ["ownr", "OWNER"],
  [`${MP4_FREEFORM_PREFIX}MusicBrainz Track Id`, "MUSICBRAINZ_TRACKID"],
  [`${MP4_FREEFORM_PREFIX}MusicBrainz Artist Id`, "MUSICBRAINZ_ARTISTID"],
  [`${MP4_FREEFORM_PREFIX}MusicBrainz Album Id`, "MUSICBRAINZ_ALBUMID"],
  [
    `${MP4_FREEFORM_PREFIX}MusicBrainz Album Artist Id`,
    "MUSICBRAINZ_ALBUMARTISTID",
  ],
  [
    `${MP4_FREEFORM_PREFIX}MusicBrainz Release Group Id`,
    "MUSICBRAINZ_RELEASEGROUPID",
  ],
  [
    `${MP4_FREEFORM_PREFIX}MusicBrainz Release Track Id`,
    "MUSICBRAINZ_RELEASETRACKID",
  ],
  [`${MP4_FREEFORM_PREFIX}MusicBrainz Work Id`, "MUSICBRAINZ_WORKID"],
  [`${MP4_FREEFORM_PREFIX}MusicBrainz Album Release Country`, "RELEASECOUNTRY"],
  [`${MP4_FREEFORM_PREFIX}MusicBrainz Album Status`, "RELEASESTATUS"],
  [`${MP4_FREEFORM_PREFIX}MusicBrainz Album Type`, "RELEASETYPE"],
  [`${MP4_FREEFORM_PREFIX}ARTISTS`, "ARTISTS"],
  [`${MP4_FREEFORM_PREFIX}ORIGINALDATE`, "ORIGINALDATE"],
  [`${MP4_FREEFORM_PREFIX}RELEASEDATE`, "RELEASEDATE"],
  [`${MP4_FREEFORM_PREFIX}ASIN`, "ASIN"],
  [`${MP4_FREEFORM_PREFIX}LABEL`, "LABEL"],
  [`${MP4_FREEFORM_PREFIX}LYRICIST`, "LYRICIST"],
  [`${MP4_FREEFORM_PREFIX}CONDUCTOR`, "CONDUCTOR"],
  [`${MP4_FREEFORM_PREFIX}REMIXER`, "REMIXER"],
  [`${MP4_FREEFORM_PREFIX}ENGINEER`, "ENGINEER"],
  [`${MP4_FREEFORM_PREFIX}PRODUCER`, "PRODUCER"],
  [`${MP4_FREEFORM_PREFIX}DJMIXER`, "DJMIXER"],
  [`${MP4_FREEFORM_PREFIX}MIXER`, "MIXER"],
  [`${MP4_FREEFORM_PREFIX}SUBTITLE`, "SUBTITLE"],
  [`${MP4_FREEFORM_PREFIX}DISCSUBTITLE`, "DISCSUBTITLE"],
  [`${MP4_FREEFORM_PREFIX}MOOD`, "MOOD"],
  [`${MP4_FREEFORM_PREFIX}ISRC`, "ISRC"],
  [`${MP4_FREEFORM_PREFIX}CATALOGNUMBER`, "CATALOGNUMBER"],
  [`${MP4_FREEFORM_PREFIX}BARCODE`, "BARCODE"],
  [`${MP4_FREEFORM_PREFIX}SCRIPT`, "SCRIPT"],
  [`${MP4_FREEFORM_PREFIX}LANGUAGE`, "LANGUAGE"],
  [`${MP4_FREEFORM_PREFIX}LICENSE`, "LICENSE"],
  [`${MP4_FREEFORM_PREFIX}MEDIA`, "MEDIA"],
]);

/** ASCII-only upper case: never `toUpperCase`, which expands `ß` to `SS`. */
export function asciiUpper(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out +=
      code >= 97 && code <= 122 ? String.fromCharCode(code - 32) : value[i];
  }
  return out;
}

/** Split a full `----:mean:name` key; the name may itself contain colons. */
export function splitFreeformAtom(
  atom: string,
): { mean: string; name: string } | undefined {
  if (!atom.startsWith("----:")) return undefined;
  const separator = atom.indexOf(":", 5);
  if (separator === -1) return undefined;
  return { mean: atom.slice(5, separator), name: atom.slice(separator + 1) };
}

const PROPERTY_ATOM = new Map<string, string>();
for (const [atom, property] of MP4_ATOM_PROPERTY) {
  PROPERTY_ATOM.set(property, atom);
}

/** `nameForPropertyKey`: the map entry, else Apple prefix + an ASCII capital key. */
function atomForProperty(property: string): string | undefined {
  const mapped = PROPERTY_ATOM.get(property);
  if (mapped !== undefined) return mapped;
  const first = property.charCodeAt(0);
  return first >= 65 && first <= 90
    ? `${MP4_FREEFORM_PREFIX}${property}`
    : undefined;
}

/**
 * The same `----:mean:` prefix with only the bare NAME upper-cased: the twin
 * TagLib produces when the property key differs from the atom name by case
 * alone (`iTunNORM` -> `ITUNNORM`). Never `atom.toUpperCase()`, which would
 * upper-case the mean and leave Apple's namespace.
 */
export function upperNameTwin(atom: string): string {
  if (!atom.startsWith(MP4_FREEFORM_PREFIX)) return atom;
  return (
    MP4_FREEFORM_PREFIX + asciiUpper(atom.slice(MP4_FREEFORM_PREFIX.length))
  );
}

/** TagLib's `propertyKeyForName`: the explicit entry, else the prefix-derived
 * name; undefined for an unmapped 4CC or a foreign mean. */
export function atomPropertyKey(atom: string): string | undefined {
  const mapped = MP4_ATOM_PROPERTY.get(atom);
  if (mapped !== undefined) return mapped;
  if (!atom.startsWith(MP4_FREEFORM_PREFIX)) return undefined;
  const name = atom.slice(MP4_FREEFORM_PREFIX.length);
  return name === "" ? undefined : name;
}

/** The camelCase property field an atom provisions, if any. */
export function atomDerivedField(atom: string): string | undefined {
  const property = atomPropertyKey(atom);
  if (property === undefined) return undefined;
  return fromTagLibKey(asciiUpper(property));
}

/** True for an Apple freeform atom holding UTF-8 text (log type 1). */
export function isTextFreeform(
  atom: string,
  type: number | undefined,
): boolean {
  return type === 1 && atom.startsWith(MP4_FREEFORM_PREFIX);
}

const PAIR_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["trkn", ["trackNumber", "totalTracks"]],
  ["disk", ["discNumber", "totalDiscs"]],
]);

/** The property fields an atom edit owns (empty for unowned/typed atoms). */
export function atomFields(atom: string, type?: number): readonly string[] {
  if (atom.startsWith("----:")) {
    if (!isTextFreeform(atom, type)) return [];
    const property = atomPropertyKey(atom);
    if (property === undefined) return [];
    const upper = asciiUpper(property);
    const rebuilt = atomForProperty(upper);
    const owned =
      rebuilt === atom ||
      rebuilt === upperNameTwin(atom) ||
      isAliasSpelling(property) ||
      isAliasSpelling(upper);
    return owned ? [fromTagLibKey(upper)] : [];
  }
  if (atom === "rtng") return ["itunesAdvisory"];
  const pair = PAIR_FIELDS.get(atom);
  if (pair !== undefined) return pair;
  if (atom === "covr" || atom === "stem" || atom === "chpl") return [];
  const property = MP4_ATOM_PROPERTY.get(atom);
  return property === undefined ? [] : [fromTagLibKey(property)];
}

/** Field -> the atoms TagLib's table names for it (pair fields included). */
const FIELD_ATOMS = new Map<string, string[]>();
function addFieldAtom(field: string, atom: string): void {
  const atoms = FIELD_ATOMS.get(field);
  if (atoms === undefined) FIELD_ATOMS.set(field, [atom]);
  else if (!atoms.includes(atom)) atoms.push(atom);
}
for (const [atom, property] of MP4_ATOM_PROPERTY) {
  const field = fromTagLibKey(property);
  addFieldAtom(field, atom);
  if (atom === "trkn") addFieldAtom("totalTracks", atom);
  if (atom === "disk") addFieldAtom("totalDiscs", atom);
}
addFieldAtom("itunesAdvisory", "rtng");

/** The native RATING atom the ratings channel mirrors on MP4. */
export const MP4_RATING_ATOM = `${MP4_FREEFORM_PREFIX}RATING`;

/** The freeform advisory atom the native rtng byte supersedes. */
export const MP4_ADVISORY_ATOM = `${MP4_FREEFORM_PREFIX}ITUNESADVISORY`;

/** The property field the native rtng atom provisions. */
export const MP4_ADVISORY_FIELD = "itunesAdvisory";

/** The exact MP4 freeform atom a property write lands in, or `undefined`. */
export function freeformAtomForProperty(wireKey: string): string | undefined {
  if (wireKey.startsWith("_") || wireKey.startsWith("----:")) return undefined;
  const table = PROPERTIES as Record<
    string,
    { mappings?: { mp4?: unknown } } | undefined
  >;
  const meta = table[fromTagLibKey(wireKey)] ?? table[wireKey];
  const atom = meta?.mappings?.mp4;
  if (typeof atom === "string") {
    return atom.startsWith("----:") ? atom : undefined;
  }
  return `${MP4_FREEFORM_PREFIX}${wireKey}`;
}

/**
 * The write key that explicitly rewrites a TYPED freeform atom: a non-empty
 * value under the atom's own bare name or TagLib property key, never an alias
 * (`barcode` does not name UPC). A field TagLib stores on a standard 4CC never
 * targets a freeform twin, so a typed `----:TITLE` survives `title` writes.
 */
export function writtenKeyForTypedAtom(
  atom: string,
  entries: Readonly<Record<string, readonly string[] | undefined>>,
): string | undefined {
  const parts = splitFreeformAtom(atom);
  if (parts === undefined) return undefined;
  const property = atomPropertyKey(atom) ?? parts.name;
  const names = new Set([parts.name, property].map(asciiUpper));
  for (const [key, values] of Object.entries(entries)) {
    if (!names.has(asciiUpper(toTagLibKey(key)))) continue;
    const field = fromTagLibKey(toTagLibKey(key));
    if (
      atomsForField(field).some((candidate) => !candidate.startsWith("----:"))
    )
      continue;
    if (values?.some((value) => value !== "")) return key;
  }
  return undefined;
}

type AtomHandler =
  | "freeform"
  | "intPair"
  | "intPairNoTrailing"
  | "bool"
  | "int"
  | "textOrInt"
  | "uint"
  | "longLong"
  | "byte"
  | "gnre"
  | "covr"
  | "stem"
  | "textImplicit"
  | "text";

/** TagLib's `nameHandlerMap()`, keyed by the atom's raw name. */
const ATOM_HANDLERS: ReadonlyMap<string, AtomHandler> = new Map([
  ["----", "freeform"],
  ["trkn", "intPair"],
  ["disk", "intPairNoTrailing"],
  ["cpil", "bool"],
  ["pgap", "bool"],
  ["pcst", "bool"],
  ["shwm", "bool"],
  ["tmpo", "int"],
  ["©mvi", "int"],
  ["©mvc", "int"],
  ["hdvd", "int"],
  ["rate", "textOrInt"],
  ["tvsn", "uint"],
  ["tves", "uint"],
  ["cnID", "longLong"],
  ["sfID", "uint"],
  ["atID", "uint"],
  ["geID", "uint"],
  ["cmID", "uint"],
  ["plID", "longLong"],
  ["stik", "byte"],
  ["rtng", "byte"],
  ["akID", "byte"],
  ["gnre", "gnre"],
  ["covr", "covr"],
  ["stem", "stem"],
  ["purl", "textImplicit"],
  ["egid", "textImplicit"],
]);

const STORED_AS_INT: ReadonlySet<AtomHandler> = new Set([
  "bool",
  "int",
  "uint",
  "longLong",
  "byte",
  "gnre",
]);

// `String::toInt` uses wcstol; Emscripten's musl skips its wide whitespace set.
const LEADING_MAPPED_INTEGER =
  /^[ \t\n\v\f\r\u0085\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000]*([+-]?\d+)/;
const LEADING_ASCII_INTEGER = /^[ \t\n\v\f\r]*([+-]?\d+)/;
const WHOLE_ASCII_INTEGER = /^[ \t\n\v\f\r]*[+-]?\d+$/;
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

function clampLong(value: number): number {
  if (value > INT32_MAX) return INT32_MAX;
  if (value < INT32_MIN) return INT32_MIN;
  return value;
}

function parseIntLike(text: string): number {
  const match = LEADING_MAPPED_INTEGER.exec(text);
  return match === null ? 0 : clampLong(Number(match[1]));
}

function parseAsciiInt(text: string): number {
  const match = LEADING_ASCII_INTEGER.exec(text);
  return match === null ? 0 : clampLong(Number(match[1]));
}

/** The IntPair property form: the total is omitted when it is zero. */
function renderPairText(text: string): string {
  const [first = "", second] = text.split("/");
  const number = parseIntLike(first);
  const total = second === undefined ? 0 : parseIntLike(second);
  return total === 0 ? String(number) : `${number}/${total}`;
}

/**
 * Render a written atom value the way `getMP4Item()` reads the applied item
 * (`mp4itemfactory.cpp`'s handler map): `tmpo "120.5"` -> `"120"`, `trkn
 * "07/09"` -> `"7/9"`, `disk "5/0"` -> `"5"`, `cpil "true"` -> `"0"`.
 */
export function renderAtomText(atom: string, text: string): string {
  if (atom.startsWith("----:")) return text;
  const handler = ATOM_HANDLERS.get(atom);
  if (!MP4_ATOM_PROPERTY.has(atom)) {
    if (handler === "covr" || handler === "stem") return "";
    if (
      handler !== undefined &&
      STORED_AS_INT.has(handler) &&
      WHOLE_ASCII_INTEGER.test(text)
    ) {
      return String(parseAsciiInt(text));
    }
    return text;
  }
  switch (handler) {
    case "intPair":
    case "intPairNoTrailing":
      return renderPairText(text);
    case "bool":
      return parseIntLike(text) !== 0 ? "1" : "0";
    case "int":
    case "gnre":
      return String(parseIntLike(text));
    case "uint":
      // String::number takes an int, so a UInt reads back signed on wasm32.
      return String(parseIntLike(text));
    case "byte":
      return String(parseIntLike(text) & 0xff);
    default:
      return text;
  }
}

/** A captured atom name, or its name with the AtomDataType when known. */
export type CapturedAtom = string | readonly [atom: string, type?: number];

/**
 * The atoms a field's writes land on: owned captured names first (the `Mood`
 * seed), the TagLib table only when the file has none. A bare string is text;
 * a typed pair is never a write target.
 */
export function atomsForField(
  field: string,
  capturedNames: Iterable<CapturedAtom> = [],
): string[] {
  const canonical = fromTagLibKey(toTagLibKey(field));
  const captured: string[] = [];
  for (const entry of capturedNames) {
    const atom = typeof entry === "string" ? entry : entry[0];
    const type = typeof entry === "string" ? 1 : (entry[1] ?? 1);
    if (
      !captured.includes(atom) &&
      atomFields(atom, type).includes(canonical)
    ) {
      captured.push(atom);
    }
  }
  return captured.length > 0
    ? captured
    : [...(FIELD_ATOMS.get(canonical) ?? [])];
}
