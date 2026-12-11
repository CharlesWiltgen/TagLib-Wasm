/**
 * MP4 atom ownership, derived from TagLib itself (ADR-010 decision 7).
 *
 * `MP4_ATOM_PROPERTY` is the full protected `mp4itemfactory.cpp`
 * `namePropertyMap()` — all 40 standard 4CCs and 32 explicit freeform names,
 * including atoms taglib-wasm does not expose publicly. It is NOT
 * `constants/properties.ts`'s `mp4AtomWireKey` table: that one is built from
 * the public PROPERTIES list and omits most of TagLib's map.
 *
 * A freeform `----:com.apple.iTunes:N` atom is owned only when TagLib rebuilds
 * it (or its ASCII upper-cased twin) from the property key, or when its name
 * is a taglib-ry0r alias spelling of the field. A typed atom is never owned.
 */

import {
  fromTagLibKey,
  isAliasSpelling,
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

/** `nameForPropertyKey`: the map entry, else Apple prefix + an ASCII capital
 * key, else undefined. */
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

/**
 * The atoms a field's writes land on: the file's captured names first (the
 * `Mood` seed), the TagLib table only when the file has none. A captured name
 * counts only when the field owns it, so a twin of a standard atom does not
 * displace the standard atom.
 */
export function atomsForField(
  field: string,
  capturedNames: Iterable<string> = [],
): string[] {
  const canonical = fromTagLibKey(toTagLibKey(field));
  const captured: string[] = [];
  for (const atom of capturedNames) {
    if (!captured.includes(atom) && atomFields(atom, 1).includes(canonical)) {
      captured.push(atom);
    }
  }
  return captured.length > 0
    ? captured
    : [...(FIELD_ATOMS.get(canonical) ?? [])];
}
