import type { OpenList } from "./open-list.ts";
import type { PropertyKey } from "../constants/properties.ts";

/**
 * Basic metadata tags common to all audio formats.
 * String fields always return arrays to support multi-value metadata.
 * All fields are optional as not all formats support all fields.
 *
 * @example
 * ```typescript
 * const tag: Tag = {
 *   title: ["Song Title"],
 *   artist: ["Artist Name"],
 *   album: ["Album Name"],
 *   year: 2025,
 *   track: 5
 * };
 * ```
 */
export interface Tag {
  /** Track title */
  readonly title?: string[];
  /** Artist name */
  readonly artist?: string[];
  /** Album name */
  readonly album?: string[];
  /** Comment */
  readonly comment?: string[];
  /** Genre */
  readonly genre?: string[];
  /** Year */
  readonly year?: number;
  /** Track number */
  readonly track?: number;
}

/**
 * Basic tag data as returned by the internal FileHandle interface.
 * Single string values (not arrays): each scalar field comes from the live
 * TagLib tag's scalar getter (multi-value fields use TagLib's format
 * separator, `" / "` for generic/Xiph and `", "` for MP4).
 * @internal
 */
export interface BasicTagData {
  title: string;
  artist: string;
  album: string;
  comment: string;
  genre: string;
  year: number;
  track: number;
}

/** The text fields that {@link TagInput} and {@link ExtendedTag} have beside those they list. */
export type OtherTextField =
  | "remixedBy"
  | "language"
  | "publisher"
  | "mood"
  | "media"
  | "grouping"
  | "work"
  | "catalogNumber"
  | "barcode"
  | "musicbrainzReleaseArtistId"
  | "musicbrainzWorkId"
  | "musicbrainzReleaseTrackId"
  | "podcastId"
  | "podcastUrl"
  | "radioStationOwner"
  | "asin"
  | "script"
  | "involvedPeople"
  | "encoding";

/**
 * Input type for writing tags. Accepts both single strings and arrays.
 *
 * @example
 * ```typescript
 * await applyTags(file, {
 *   title: "New Title",
 *   artist: ["Artist One", "Artist Two"],
 *   year: 2025
 * });
 * ```
 */
export interface TagInput extends Readonly<
  Partial<Record<OtherTextField, string | string[]>>
> {
  /** Unsynchronized lyrics; of the entries that readTags() gives, the text. */
  readonly lyrics?:
    | string
    | string[]
    | import("../constants/complex-properties.ts").UnsyncedLyrics[];
  /** Track title */
  readonly title?: string | string[];
  /** Artist name */
  readonly artist?: string | string[];
  /** Album name */
  readonly album?: string | string[];
  /** Comment */
  readonly comment?: string | string[];
  /** Genre */
  readonly genre?: string | string[];
  /** Year */
  readonly year?: number;
  /**
   * Full release date (e.g. "1975-10-31" or "1975"). Maps to the same DATE tag
   * as {@link year}; when both are given and differ from what the file has, `date`
   * counts, and a `year` that says something else is in `notStored`.
   */
  readonly date?: string | string[];
  /** Track number */
  readonly track?: number;
  /**
   * Raw track field (e.g. "03" or "3/12"). Maps to the same TRACKNUMBER tag as
   * {@link track}; when both are given and differ from what the file has,
   * `trackNumber` counts, for it has the zeros and the "/total" that a number
   * cannot have, and a `track` that says something else is in `notStored`.
   */
  readonly trackNumber?: string | string[];

  // Extended string fields
  readonly appleSoundCheck?: string | string[];
  readonly albumArtist?: string | string[];
  readonly composer?: string | string[];
  readonly conductor?: string | string[];
  readonly copyright?: string | string[];
  readonly encodedBy?: string | string[];
  readonly isrc?: string | string[];
  readonly lyricist?: string | string[];
  readonly titleSort?: string | string[];
  readonly artistSort?: string | string[];
  readonly albumSort?: string | string[];
  readonly albumArtistSort?: string | string[];
  readonly composerSort?: string | string[];
  readonly label?: string | string[];
  readonly subtitle?: string | string[];
  readonly producer?: string | string[];
  readonly originalArtist?: string | string[];
  readonly originalAlbum?: string | string[];
  readonly originalDate?: string | string[];
  readonly acoustidFingerprint?: string | string[];
  readonly acoustidId?: string | string[];
  readonly musicbrainzTrackId?: string | string[];
  readonly musicbrainzReleaseId?: string | string[];
  readonly musicbrainzArtistId?: string | string[];
  readonly musicbrainzReleaseGroupId?: string | string[];
  /** Release type (album, single, EP, compilation, ...); multi-value allowed */
  readonly releaseType?: string | string[];
  /** Release country (ISO 3166-1 code, e.g. "US"); multi-value allowed */
  readonly releaseCountry?: string | string[];
  /** Release status (official, promotion, bootleg, ...); multi-value allowed */
  readonly releaseStatus?: string | string[];
  /** Content advisory in the ITUNESADVISORY convention ('1' = explicit, '2' = clean, '0' = unspecified) */
  readonly itunesAdvisory?: string | string[];
  /**
   * Content advisory tri-state: "explicit" | "clean" | "unspecified". Stored
   * as the ITUNESADVISORY property on every format (TagLib maps it per
   * format). "unspecified" clears the property; undefined leaves it unchanged.
   * Beside {@link itunesAdvisory} the same holds as for `year` beside `date`.
   */
  readonly advisory?: "explicit" | "clean" | "unspecified";
  readonly replayGainTrackGain?: string | string[];
  readonly replayGainTrackPeak?: string | string[];
  readonly replayGainAlbumGain?: string | string[];
  readonly replayGainAlbumPeak?: string | string[];
  // EBU R128 loudness gains (RFC 7845): a number is DECIBELS, converted to
  // the signed Q7.8 wire value with round(dB x 256) (e.g. -2.23828125 ->
  // "-573"); a string[] is the raw wire integer, written verbatim.
  readonly r128TrackGain?: number | string[];
  readonly r128AlbumGain?: number | string[];

  // Extended numeric fields
  readonly discNumber?: number;
  readonly totalTracks?: number;
  readonly totalDiscs?: number;
  /** Integer BPM. The typed surface is integer by convention — the read
   * side narrows any wire value to its leading integer, so a fractional
   * value is truncated toward zero on write to keep all formats in
   * agreement (ID3v2 would store "120.5" verbatim while MP4's tmpo atom
   * int-converts; taglib-ory8). */
  readonly bpm?: number;

  // Extended boolean fields
  readonly compilation?: boolean;
}

/**
 * Extended metadata with format-agnostic field names.
 * Includes advanced fields like MusicBrainz IDs, ReplayGain values,
 * and other specialized metadata. Field availability depends on
 * the audio format and existing metadata.
 *
 * @example
 * ```typescript
 * const extTag: ExtendedTag = {
 *   ...basicTag,
 *   albumArtist: ["Various Artists"],
 *   musicbrainzTrackId: ["123e4567-e89b-12d3-a456-426614174000"],
 *   replayGainTrackGain: ["-6.54 dB"],
 *   bpm: 120
 * };
 * ```
 */
export interface ExtendedTag
  extends Tag, Readonly<Partial<Record<OtherTextField, string[]>>> {
  /**
   * Full release date as stored in the DATE tag (e.g. "1975-10-31" or "1975").
   * Preserves day/month precision that the numeric {@link Tag.year} cannot.
   */
  readonly date?: string | string[];
  /**
   * Raw track field as stored in TRACKNUMBER (e.g. "03" or "3/12"). Preserves
   * the zero-padding and the "/total" suffix that the numeric
   * {@link Tag.track} cannot, so a readTags() -> applyTags() round-trip does
   * not silently drop them (taglib-qpl).
   */
  readonly trackNumber?: string | string[];
  /** AcoustID fingerprint (Chromaprint) */
  readonly acoustidFingerprint?: string[];
  /** AcoustID UUID */
  readonly acoustidId?: string[];
  /** MusicBrainz Track ID */
  readonly musicbrainzTrackId?: string[];
  /** MusicBrainz Release ID */
  readonly musicbrainzReleaseId?: string[];
  /** MusicBrainz Artist ID */
  readonly musicbrainzArtistId?: string[];
  /** MusicBrainz Release Group ID */
  readonly musicbrainzReleaseGroupId?: string[];
  /** Release type (album, single, EP, compilation, ...); multi-value */
  readonly releaseType?: string[];
  /** Release country (ISO 3166-1 code, e.g. "US"); multi-value */
  readonly releaseCountry?: string[];
  /** Release status (official, promotion, bootleg, ...); multi-value */
  readonly releaseStatus?: string[];
  /** Content advisory in the ITUNESADVISORY convention ('1' = explicit, '2' = clean, '0' = unspecified) */
  readonly itunesAdvisory?: string[];
  /**
   * Content advisory tri-state (taglib-an30): "explicit" | "clean" |
   * "unspecified" ("0" and absence both read as unspecified; unknown raw
   * values leave it unset while itunesAdvisory keeps the raw string).
   */
  readonly advisory?: "explicit" | "clean" | "unspecified";
  /** Album artist (different from track artist) */
  readonly albumArtist?: string[];
  /** Composer */
  readonly composer?: string[];
  /** Disc number */
  readonly discNumber?: number;
  /** Total tracks on album */
  readonly totalTracks?: number;
  /** Total discs in release */
  readonly totalDiscs?: number;
  /** BPM (beats per minute), always an integer — the typed surface narrows
   * to the leading integer on read and truncates fractional writes
   * (taglib-ory8). */
  readonly bpm?: number;
  /** Compilation flag */
  readonly compilation?: boolean;
  /** Sort title for alphabetization */
  readonly titleSort?: string[];
  /** Sort artist for alphabetization */
  readonly artistSort?: string[];
  /** Sort album for alphabetization */
  readonly albumSort?: string[];
  /** Sort album artist for alphabetization */
  readonly albumArtistSort?: string[];
  /** Sort composer for alphabetization */
  readonly composerSort?: string[];
  /** Conductor */
  readonly conductor?: string[];
  /** Copyright */
  readonly copyright?: string[];
  /** Encoded by */
  readonly encodedBy?: string[];
  /** ISRC (International Standard Recording Code) */
  readonly isrc?: string[];
  /** Lyricist */
  readonly lyricist?: string[];
  /** Record label */
  readonly label?: string[];
  /** Subtitle or description refinement */
  readonly subtitle?: string[];
  /** Producer */
  readonly producer?: string[];
  /** Original artist of a cover or remix */
  readonly originalArtist?: string[];
  /** Original album of a cover or remix */
  readonly originalAlbum?: string[];
  /** Original release date */
  readonly originalDate?: string[];

  // ReplayGain fields
  /** ReplayGain track gain in dB (e.g., "-6.54 dB") */
  readonly replayGainTrackGain?: string[];
  /** ReplayGain track peak value (0.0-1.0) */
  readonly replayGainTrackPeak?: string[];
  /** ReplayGain album gain in dB */
  readonly replayGainAlbumGain?: string[];
  /** ReplayGain album peak value (0.0-1.0) */
  readonly replayGainAlbumPeak?: string[];
  // EBU R128 loudness gains (RFC 7845) as DECIBEL numbers: the wire value is
  // a signed Q7.8 integer (dB x 256, e.g. "-573" = -2.23828125 dB) and the
  // typed surface converts, so readTags() returns -2.23828125. Lossless on
  // readTags() -> applyTags() round-trips (see TagInput.r128TrackGain).
  readonly r128TrackGain?: number;
  readonly r128AlbumGain?: number;

  // Apple Sound Check
  /** Apple Sound Check normalization data (iTunNORM) */
  readonly appleSoundCheck?: string[];
  /** Apple gapless playback data: encoder delay and padding (iTunSMPB) */
  readonly appleGaplessInfo?: string[];
  /** Embedded pictures/artwork */
  readonly pictures?: import("./pictures.ts").Picture[];
  /** Popularity/rating data. Same shape as {@link AudioFile.getRatings}. */
  readonly ratings?: import("../constants/complex-properties.ts").Rating[];
  /** Unsynchronized lyrics. Same shape as {@link AudioFile.getLyrics}. */
  readonly lyrics?: import("../constants/complex-properties.ts").UnsyncedLyrics[];
  /**
   * Chapter markers. Populated from ID3v2 CHAP frames (MP3), QuickTime chapter
   * tracks, or Nero `chpl` atoms (MP4). See {@link Chapter}.
   */
  readonly chapters?: import("./chapters.ts").Chapter[];
  /** Parsed BWF `bext` (Broadcast Audio Extension) chunk. WAV and FLAC only. */
  readonly bext?: import("./bwf.ts").BroadcastAudioExtension;
  /** Raw BWF `bext` chunk bytes. WAV and FLAC only. */
  readonly bextData?: Uint8Array<ArrayBuffer>;
  /** Raw iXML chunk as a string. WAV and FLAC only. */
  readonly ixml?: string;
  /**
   * Raw wire-key values requested via `includeProperties` (taglib-3s1f):
   * keys outside the modeled typed set surface here under their exact WIRE
   * names (e.g. `{ CATALOGNUMBER: ["LC1234"] }`). Present only when the read
   * was asked for them; absent keys are omitted. Never written back —
   * `normalizeTagInput` ignores it, so a readTags() -> applyTags() round-trip
   * cannot create an EXTRAPROPERTIES tag.
   */
  readonly extraProperties?: Record<string, string[]>;
}

/**
 * Format-specific storage mapping for one metadata field.
 *
 * This is the shape of `PROPERTIES.<key>.mappings`: it names the ID3v2 frame
 * (and TXXX description), Vorbis comment, MP4 atom, or WAV INFO chunk where a
 * field is stored. It is descriptive metadata; reads and writes go through the
 * property key and TagLib's `PropertyMap` translation.
 */
export interface FieldMapping {
  /** MP3 ID3v2 mapping */
  id3v2?: {
    frame: string;
    description?: string; // For TXXX frames
  };
  /** FLAC/OGG Vorbis Comments mapping */
  vorbis?: string;
  /** MP4/M4A atom mapping */
  mp4?: string;
  /** WAV INFO chunk mapping */
  wav?: string;
}

/**
 * Extended metadata properties map with known-key autocomplete.
 * Known keys (from PROPERTIES) are optional and provide IDE autocomplete.
 * Arbitrary string keys are also supported for non-standard fields.
 *
 * @example
 * ```typescript
 * const properties: PropertyMap = {
 *   title: ["Song Title"],
 *   artist: ["Artist Name"],
 *   musicbrainzTrackId: ["123e4567-e89b-12d3-a456-426614174000"]
 * };
 * ```
 */
export type PropertyMap = { [K in PropertyKey]?: string[] } & {
  [key: string]: string[] | undefined;
};

/**
 * What `setProperties()` takes: a {@link PropertyMap}, where a field with one
 * value may also be given as a plain string. An empty string or list removes
 * the field.
 */
export type PropertyInput = {
  readonly [K in PropertyKey]?: string | readonly string[];
} & {
  readonly [key: string]: string | readonly string[] | undefined;
};

/** Options for a write of properties or tags. */
export interface PropertyWriteOptions {
  /**
   * Throw an error with the code `PROPERTY_NOT_STORED`, and write nothing, when
   * something was not stored. By default the keys of that are returned as
   * `notStored` and the rest is written. What is in `leftOut` is no reason to throw.
   */
  strict?: boolean;
}

/** What a write of properties or tags to a file reports. */
export interface TagWriteResult {
  /**
   * The fields that were not stored in full, named and ordered as in the call:
   *   - no tag of the file can hold the value,
   *   - it is no name of a field (`ALBUM` for `album`, or a misspelling),
   *   - it differs from another field of the same property: a `year` from `date`, a
   *     `track` from `trackNumber`, or an `advisory` from `itunesAdvisory`,
   *   - it states a rating or chapters as text, and the tags have no `ratings` or
   *     `chapters`.
   * Empty when everything is stored.
   */
  notStored: string[];
  /**
   * The fields that were left out on purpose, because they say something about the audio
   * that they were read from, such as `appleGaplessInfo`: with the value of another file,
   * players can cut the sound. The file keeps what it says itself. A field with the value
   * that the file has already is not in it. `setProperty()` writes one of these.
   */
  leftOut: string[];
}

/**
 * MP4 freeform (`----:mean:name`) data-type names exposed by TagLib-Wasm.
 *
 * `utf8` values are strings; `integer` values are numbers; every other type is
 * raw bytes (`Uint8Array`) because `utf16`/`implicit` are not self-describing
 * and `jpeg`/`png`/`bmp` are binary. `other` carries the raw AtomDataType in
 * {@link MP4FreeformItem.typeCode}.
 */
export type MP4FreeformType =
  | "implicit"
  | "utf8"
  | "utf16"
  | "jpeg"
  | "png"
  | "integer"
  | "bmp"
  | "undefined"
  | "other";

/**
 * One MP4 freeform data value.
 *
 * Freeform atoms store `mean` + `name` + one or more typed data values. A
 * multi-value atom is returned as one item per value (duplicate mean/name);
 * {@link AudioFile.setMP4FreeformItems} groups equal mean/name/type entries
 * back into one atom. Standard MP4 atoms are not freeform; use
 * `properties()`/`getMP4Item()` for those.
 */
export interface MP4FreeformItem<Data extends Uint8Array = Uint8Array> {
  /** Freeform mean, e.g. "com.apple.iTunes". */
  readonly mean: string;
  /** Freeform name, exact case, e.g. "Acoustid Fingerprint". */
  readonly name: string;
  /** Data type; see {@link MP4FreeformType}. */
  readonly type: MP4FreeformType;
  /** Raw AtomDataType code; present and required when `type` is "other". */
  readonly typeCode?: number;
  /**
   * One data value: a string for `utf8`; a number for a 4-byte `integer`;
   * raw bytes for every other type (including `utf16` and `implicit`).
   */
  readonly value: string | number | Data;
}

/** The list of `MP4FreeformItem` that the library gives, which also takes your own. */
export type MP4FreeformItemList = OpenList<
  MP4FreeformItem<Uint8Array<ArrayBuffer>>,
  MP4FreeformItem
>;

/**
 * Raw freeform entry crossing the FileHandle boundary: one value as bytes and
 * its numeric AtomDataType.
 * @internal
 */
export interface RawMP4FreeformItem {
  readonly mean: string;
  readonly name: string;
  readonly type: number;
  readonly value: Uint8Array;
}
