/**
 * Shared key sets for the typed PropertyMap bridge (taglib-saq6 split).
 *
 * Read and write halves must agree on what the name of a field stands for.
 */

import {
  asciiUpper,
  canonicalPropertyKey,
  fromTagLibKey,
  PROPERTIES,
  type PropertyKey,
  toTagLibKey,
} from "../constants/properties.ts";
import type { ExtendedTag, TagInput } from "../types.ts";
import { LEGACY_SCALAR_KEYS } from "./basic-tag.ts";

export const BASIC_PROPERTY_KEYS: Record<string, string> = {
  title: "title",
  artist: "artist",
  album: "album",
  comment: "comment",
  genre: "genre",
  date: "year",
  trackNumber: "track",
};

export const NUMERIC_FIELDS: Record<string, true> = {
  discNumber: true,
  totalTracks: true,
  totalDiscs: true,
  bpm: true,
};

/** The fields of TagInput that are another form of a property, by the key of that one. */
const FORMS: {
  readonly [K in Exclude<keyof TagInput, PropertyKey>]-?: string;
} = {
  year: toTagLibKey("year"),
  track: toTagLibKey("track"),
  advisory: toTagLibKey("itunesAdvisory"),
};

/**
 * What a file says about its own audio is a property of the audio, not metadata (owner
 * decision, 2026-12-20), and wrong beside other audio. So a copy of tags does not bring
 * it, and clearTags() leaves it. Loudness (ReplayGain, Sound Check, R128) is metadata.
 */
export const INTRINSIC_PROPERTIES: readonly string[] = [
  // The silence to skip for gapless playback: Apple, as text or in an ID3v2 comment.
  "ITUNSMPB",
  "COMMENT:ITUNSMPB",
  // The speaker layout: the FLAC tools.
  "WAVEFORMATEXTENSIBLE_CHANNEL_MASK",
  // The bit rate, the volume that players go by, and what can play it: Windows Media.
  "ISVBR",
  "VBRPEAK",
  "PEAKVALUE",
  "AVERAGELEVEL",
  "WM/WMADRCAVERAGEREFERENCE",
  "WM/WMADRCAVERAGETARGET",
  "WM/WMADRCPEAKREFERENCE",
  "WM/WMADRCPEAKTARGET",
  "DEVICECONFORMANCETEMPLATE",
  "WMFSDKVERSION",
  "WMFSDKNEEDED",
  "MEDIAFOUNDATIONVERSION",
  // How the volume of the audio itself was changed: mp3gain and aacgain, to undo it.
  "MP3GAIN_UNDO",
  "MP3GAIN_MINMAX",
  "MP3GAIN_ALBUM_MINMAX",
  "REPLAYGAIN_UNDO",
  "REPLAYGAIN_TRACK_MINMAX",
  "REPLAYGAIN_ALBUM_MINMAX",
  // The length of the audio: ID3v2 TLEN. The settings of its encoder: iTunes.
  "LENGTH",
  "ENCODING PARAMS",
];

/** What readTags() gives beside the TagInput fields: each has methods of its own. */
const STRUCTURED_FIELDS: {
  readonly [K in Exclude<keyof ExtendedTag, keyof TagInput>]-?: true;
} = {
  pictures: true,
  ratings: true,
  chapters: true,
  bext: true,
  bextData: true,
  ixml: true,
  extraProperties: true,
  appleGaplessInfo: true,
};

/** The field that has the value of an old name: year for YEAR. */
const oldNameOf = (field: string): string | undefined =>
  Object.entries(LEGACY_SCALAR_KEYS).find(([, old]) => old === field)?.[0];

/**
 * What a write of tags does with a field, by its name:
 *   - "text": it is written. A property of PROPERTIES, another form of one, or a name of
 *     its own as a file stores it ("MYCUSTOM").
 *   - "ratings", "chapters": it is not. It states that field as text, as some formats do,
 *     and would replace what the file it is written to has.
 *   - "elsewhere": it is not, as documented. It has methods of its own, or belongs to the
 *     audio.
 *   - "unknown": it is not. Another spelling of a property ("ALBUM", "YEAR"), or a name in
 *     small letters that is no property, which is likely misspelled.
 */
type FieldKind = "text" | "ratings" | "chapters" | "elsewhere" | "unknown";

/** What a name stands for: every rule on names of fields is here. */
export interface ResolvedField {
  /** The key of the property that the field states, the same for all its spellings. */
  readonly property: string;
  readonly kind: FieldKind;
}

export function resolveField(field: string): ResolvedField {
  const form = Object.hasOwn(FORMS, field)
    ? FORMS[field as keyof typeof FORMS]
    : undefined;
  const property = form ?? canonicalPropertyKey(field);
  const isText = form !== undefined || Object.hasOwn(PROPERTIES, field);
  return { property, kind: kindOf(field, property, isText) };
}

function kindOf(field: string, property: string, isText: boolean): FieldKind {
  if (field === "RATING") return "ratings";
  if (/^CHAPTER\d+(NAME|URL)?$/.test(field)) return "chapters";
  if (
    Object.hasOwn(STRUCTURED_FIELDS, field) ||
    INTRINSIC_PROPERTIES.includes(property)
  ) {
    return "elsewhere";
  }
  if (isText) return "text";
  const isOwnName =
    asciiUpper(field) === field &&
    fromTagLibKey(field) === field &&
    oldNameOf(field) === undefined;
  return isOwnName ? "text" : "unknown";
}

/** The field to use for a name that is none, where the name leaves no doubt. */
export function fieldMeantBy(name: string): string | undefined {
  const field = oldNameOf(name) ?? fromTagLibKey(canonicalPropertyKey(name));
  return Object.hasOwn(PROPERTIES, field) || Object.hasOwn(FORMS, field)
    ? field
    : undefined;
}
