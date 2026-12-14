/**
 * TagLib's MP4 `namePropertyMap()` (40 standard 4CCs + 32 explicit freeform
 * names), used by the read API to determine whether an exact atom key maps to
 * a property slot. Writes use TagLib's own ItemFactory natively.
 */

const MP4_FREEFORM_PREFIX = "----:com.apple.iTunes:";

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

/** Split a full `----:mean:name` key; the name may itself contain colons. */
export function splitFreeformAtom(
  atom: string,
): { mean: string; name: string } | undefined {
  if (!atom.startsWith("----:")) return undefined;
  const separator = atom.indexOf(":", 5);
  if (separator === -1) return undefined;
  return { mean: atom.slice(5, separator), name: atom.slice(separator + 1) };
}
