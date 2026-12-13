import type { SaveOptions } from "../types/save-options.ts";
import type {
  AudioProperties,
  FileType,
  MP4FreeformItem,
  Picture,
  PropertyMap,
} from "../types.ts";
import type { TypedAudioProperties } from "../types/audio-formats.ts";
import type {
  Id3v2Frame,
  Rating,
  UnsyncedLyrics,
} from "../constants/complex-properties.ts";
import type { MutableTag } from "./mutable-tag.ts";
import type {
  MediaChecksum,
  MediaChecksumOptions,
} from "./audio-file-checksum.ts";
import type { FormatPropertyKey } from "../types/format-property-keys.ts";
import type {
  EventTimingCodes,
  SynchronizedLyrics,
} from "../types/synchronized.ts";
import type { NormalizedRating } from "../utils/rating.ts";

/**
 * Represents an audio file with metadata and audio properties.
 * Provides methods for reading and writing metadata, accessing audio properties,
 * and managing format-specific features.
 */
export interface AudioFile {
  /** Get the audio file format. */
  getFormat(): FileType;

  /**
   * Get the tag object for reading/writing basic metadata.
   *
   * Its setters are TagLib's tag-union scalar writes (`TagUnion::set*`): they
   * write every tag in the format's union — an MP3's ID3v2, ID3v1 and APEv2,
   * a FLAC's Vorbis comment, embedded ID3v2 and ID3v1, a DSDIFF's ID3v2 and
   * DIIN. {@link setProperties} is the narrower property-map write.
   */
  tag(): MutableTag;

  /** Get audio properties (duration, bitrate, sample rate, etc.). */
  audioProperties(): AudioProperties | undefined;

  /**
   * Get all metadata properties as a key-value map.
   *
   * This is the OWNING tag's map (TagLib's tag union: the first non-empty
   * tag's map), not a union projection. A value that lives only in a secondary
   * tag (MPEG APEv2, a FLAC's embedded ID3, RIFF INFO) is absent here but
   * reads through {@link tag}, the per-tag scalar projection. Writes are
   * deltas of the caller's changes, so an unrelated edit does not erase it.
   */
  properties(): PropertyMap;

  /**
   * Merge a partial PropertyMap into the file: named keys are replaced, keys
   * the map omits are left unchanged, and an empty array removes a key.
   *
   * The write follows TagLib's `File::setProperties` ownership: it reaches
   * only the tags that format's own setProperties writes — MPEG: ID3v2 and an
   * existing ID3v1 (never APEv2); FLAC: the Vorbis comment (never the embedded
   * ID3 tags); DSDIFF: ID3v2 (never DIIN); WAV: RIFF INFO and ID3v2;
   * APE/MPC/WavPack: APEv2 and an existing ID3v1; TrueAudio: ID3v2 and an
   * existing ID3v1. Use {@link tag}'s setters to write every tag in the
   * union.
   *
   * Track/disc values are written as components: a raw `TRACKNUMBER`/
   * `DISCNUMBER` value is literal, a total is independent or folded depending
   * on the format, and no component is derived from a read surface. A number
   * clear also clears its sibling total unless this update supplies one; a
   * one-shot literal `""` is a value, not a clear.
   *
   * Checks that can be decided from the staged components without consulting
   * the tags reject at this call with `MetadataError` and `details.code` set:
   * MP4 pair grammar/multiplicity (`INVALID_INPUT`/`AMBIGUOUS_VALUE`) and, on
   * a folded ID3v2 tag, a multi-value total or a total combined with a
   * multi-value number (`AMBIGUOUS_VALUE`). Ambiguity that depends on the tags
   * already on the file is a `save()` rejection with
   * `details.code === "AMBIGUOUS_VALUE"`; the file is unchanged and the
   * accepted write stays staged for a corrected retry. See the API guide,
   * "Track and disc numbers".
   */
  setProperties(properties: PropertyMap): void;

  /**
   * Get a property's values by key (typed version).
   *
   * Returns ALL values for the key — tag reads are arrays (taglib-sip2); the
   * scalar convenience lives in the typed accessors (`tag().title`). `undefined`
   * means the key is absent. Use `?.[0]` for the first value.
   */
  getProperty<K extends import("../constants.ts").PropertyKey>(
    key: K,
  ): import("../constants.ts").PropertyValue<K>[] | undefined;

  /**
   * Get a property's values by key (string version).
   *
   * Returns ALL values for the key — tag reads are arrays (taglib-sip2); the
   * scalar convenience lives in the typed accessors (`tag().title`). `undefined`
   * means the key is absent. Use `?.[0]` for the first value. A literal empty
   * value is dropped here (`[""]` reads as absent) while `properties()`
   * echoes it.
   */
  getProperty(key: string): string[] | undefined;

  /** Set a single property value (typed version). */
  setProperty<K extends import("../constants.ts").PropertyKey>(
    key: K,
    value: import("../constants.ts").PropertyValue<K>,
  ): void;

  /**
   * Set a single property value (string version).
   *
   * A `TRACKNUMBER`/`DISCNUMBER` value is a numerator and a
   * `TRACKTOTAL`/`DISCTOTAL` value is a total. Component storage, literal
   * values, and both rejection phases (call-time `details.code` checks;
   * tag-dependent `AMBIGUOUS_VALUE` at `save()`) are the same as
   * `setProperties()`.
   */
  setProperty(key: string, value: string): void;

  /**
   * Remove a single property by key.
   *
   * Equivalent to `setProperty(key, "")` — the empty-string clearing contract,
   * made explicit (taglib-qyw2). On both backends an empty write removes the
   * property from the file on save. For `TRACKNUMBER`/`DISCNUMBER` this also
   * clears the sibling total unless the same update supplies one; for
   * `TRACKTOTAL`/`DISCTOTAL` it clears the total component only.
   */
  removeProperty(key: string): void;

  /** Type-narrowing check: returns true if this file matches the given format. */
  isFormat<F extends FileType>(format: F): this is TypedAudioFile<F>;

  /** Check if this is an MP4/M4A file. */
  isMP4(): boolean;

  /** Get an MP4-specific metadata item. */
  getMP4Item(key: string): string | undefined;

  /** Set an MP4-specific metadata item. */
  setMP4Item(key: string, value: string): void;

  /** Remove an MP4-specific metadata item. */
  removeMP4Item(key: string): void;

  /**
   * Read MP4 freeform (`----:mean:name`) items with their AtomDataType and raw
   * value. One item per data value; a multi-value atom repeats mean/name.
   * Returns an empty array when the file has no freeform items.
   *
   * @throws {UnsupportedFormatError} When the file is not MP4/M4A
   */
  getMP4FreeformItems(): MP4FreeformItem[];

  /**
   * Replace every MP4 freeform item. Equal mean/name/type entries are grouped
   * into one atom; an empty array clears them all. Standard MP4 atoms are
   * unaffected.
   *
   * @throws {UnsupportedFormatError} When the file is not MP4/M4A
   * @throws {MetadataError} When an item is malformed
   */
  setMP4FreeformItems(items: readonly MP4FreeformItem[]): void;

  /**
   * Save all changes to the in-memory buffer.
   *
   * A track/disc write that is ambiguous only against the file's existing
   * tags is rejected here with `MetadataError` and
   * `details.code === "AMBIGUOUS_VALUE"` before anything is written; the
   * write stays staged for a corrected retry. Checks that can be decided from
   * the staged components reject at the write instead.
   *
   * A successful save to the source settles every staged write; a failed save
   * retains it.
   *
   * @param options - MP3/ID3 save controls; ignored for other formats.
   */
  save(options?: SaveOptions): boolean;

  /**
   * Get the current file data as a buffer, including any modifications.
   * @throws {FileOperationError} If the data lives on disk (WASI path mode)
   * and cannot be read back — never returns an empty buffer on failure.
   */
  getFileBuffer(): Uint8Array;

  /**
   * SHA-256 of the file's encoded media payload — the bytes that are the audio,
   * not the tags around them — so the digest survives a tag edit, with one
   * boundary: an ID3v2 tag appended after a FLAC's audio is inside the payload,
   * so editing it does move the hash. Formats whose payload cannot be delimited
   * answer the whole file instead and say so (`source: "file"`), where a tag
   * edit does move the hash.
   *
   * Pass `{ basis: "pcm" }` for FLAC's STREAMINFO MD5 — the digest of the
   * *uncompressed* stream, read straight from the file's first metadata block.
   * Other formats throw {@link UnsupportedFormatError}.
   *
   * @throws {MetadataError} If the handle holds no file bytes and has no
   * readable source (a partial handle that has already been saved).
   */
  mediaChecksum(options?: MediaChecksumOptions): Promise<MediaChecksum>;

  /**
   * Save all changes to a file on disk.
   *
   * A destination that resolves to the source file (an omitted path for a
   * path-opened handle, the same path, an equivalent spelling, or a symlink)
   * is in-place and settles the staged writes only after the destination
   * write commits. A different-file destination never settles the editing
   * handle, which keeps its staged writes and latest committed source for a
   * later save.
   *
   * A rejection before the write leaves the destination untouched. A general
   * I/O failure can leave a partial destination; the staged writes remain for
   * a corrected retry. A post-commit reload failure is reported and does not
   * replay the committed edits.
   *
   * @param path - Optional file path. If not provided, saves to the original path.
   * @param options - MP3/ID3 save controls; ignored for other formats.
   */
  saveToFile(path?: string, options?: SaveOptions): Promise<void>;

  /** Check if the file was loaded successfully and is valid. */
  isValid(): boolean;

  /**
   * Get all pictures/cover art from the audio file.
   *
   * Before `save()` this reports the backend's view, not the on-disk state:
   * WASI returns the staged list and Emscripten returns TagLib's normalized
   * view. Only values read after reopening the saved bytes are contractual.
   * Storage normalizes per format: APEv2 has no MIME field (reads back
   * `application/octet-stream`) and keeps at most a front and a back picture;
   * Matroska attachments have no picture type (reads back `Other`); MP4 `covr`
   * carries no type or description (reads back `FrontCover`, no description)
   * and supports only JPEG, PNG, GIF and BMP MIME types.
   */
  getPictures(): Picture[];

  /**
   * Set pictures/cover art in the audio file (replaces all existing).
   *
   * An empty list clears them and always succeeds. A non-empty list throws
   * {@link UnsupportedFormatError} on a format with no picture-capable tag
   * (MOD, S3M, XM, IT and SHN) before either backend sees the write.
   */
  setPictures(pictures: Picture[]): void;

  /**
   * Add a single picture to the audio file.
   *
   * Formats with list storage keep every picture. APEv2 (APE, WavPack, MPC)
   * has one front and one back slot: a FrontCover wins the front slot,
   * otherwise the first non-back picture is kept, and extras are discarded;
   * back covers are first-wins. Adding a FrontCover therefore replaces the
   * front slot, while a BackCover or other type fills its slot only when empty
   * and is discarded when occupied. Throws {@link UnsupportedFormatError} on
   * formats with no picture storage (see `setPictures()`).
   */
  addPicture(picture: Picture): void;

  /** Remove all pictures from the audio file. A no-op success on every format. */
  removePictures(): void;

  /**
   * Get all chapter markers, ordered by start time. Empty array if the file
   * has none. Read from ID3v2 CHAP frames (MP3) or, for MP4, QuickTime chapter
   * tracks (preferred) or Nero `chpl` atoms.
   */
  getChapters(): import("../types/chapters.ts").Chapter[];

  /**
   * Replace all chapter markers in the file with `chapters`. Only MP3 (ID3v2
   * CHAP) and MP4 are supported; other formats throw. See
   * {@link import("../types/chapters.ts").SetChaptersOptions} for MP4 options.
   */
  setChapters(
    chapters: import("../types/chapters.ts").Chapter[],
    options?: import("../types/chapters.ts").SetChaptersOptions,
  ): void;

  /**
   * Get typed synchronized lyrics (ID3v2 SYLT), one entry per frame, in file
   * order. MP3/ADTS AAC only; other formats throw. Payloads TagLib does not
   * model stay reachable through {@link getId3v2Frames}.
   */
  getSynchronizedLyrics(): SynchronizedLyrics[];

  /**
   * Replace every SYLT frame. Pass `[]` to clear. MP3/ADTS AAC only; other
   * formats throw.
   */
  setSynchronizedLyrics(lyrics: SynchronizedLyrics[]): void;

  /**
   * Get the typed event timing codes frame (ID3v2 ETCO), or `null` when the
   * tag has none. MP3/ADTS AAC only; other formats throw.
   */
  getEventTimingCodes(): EventTimingCodes | null;

  /**
   * Replace the ETCO frame; `null` removes it. MP3/ADTS AAC only; other
   * formats throw.
   */
  setEventTimingCodes(codes: EventTimingCodes | null): void;

  /**
   * Parsed BWF `bext` (Broadcast Audio Extension) chunk, or `undefined` if the
   * file has none / the chunk is too short to parse. WAV and FLAC only.
   */
  getBext(): import("../types/bwf.ts").BroadcastAudioExtension | undefined;

  /** Encode and write a `bext` chunk. Throws UnsupportedFormatError for non-WAV/FLAC. */
  setBext(bext: import("../types/bwf.ts").BroadcastAudioExtension): void;

  /** Raw `bext` chunk bytes (escape hatch for vendor extensions), or `undefined` if absent. */
  getBextData(): Uint8Array | undefined;

  /** Write raw `bext` chunk bytes; `null` removes the chunk. Throws for non-WAV/FLAC. */
  setBextData(data: Uint8Array | null): void;

  /** Raw iXML chunk as a string, or `undefined` if absent. WAV and FLAC only. */
  getIxml(): string | undefined;

  /** Write the iXML chunk; `null` removes it. Throws for non-WAV/FLAC. */
  setIxml(data: string | null): void;

  /** Get all ratings (normalized 0.0-1.0) from the audio file. */
  getRatings(): Rating[];

  /** Set ratings in the audio file (replaces all existing). */
  setRatings(ratings: Rating[]): void;

  /** Get the primary rating (first one found, normalized 0.0-1.0), or undefined. */
  getRating(): NormalizedRating | undefined;

  /** Set the primary rating (normalized 0.0-1.0). */
  setRating(rating: number, email?: string): void;

  /**
   * Raw ID3v2 frame bodies by frame ID (MP3 only) — the escape hatch for
   * vendor/unmodeled frames (RGAD, NCON, SYTC, custom TXXX...). Reads reflect
   * persisted file state plus staged raw-frame changes; pending typed edits
   * may not be visible until save (backend-dependent for modeled IDs).
   */
  getId3v2Frames(id?: string): Id3v2Frame[];

  /**
   * Replace ALL frames carrying `id` with the given bodies (per-ID list
   * replace; empty array removes them all). Bytes round-trip verbatim for
   * IDs TagLib does not model. MP3 only.
   */
  setId3v2Frames(id: string, data: Uint8Array[]): void;

  /** Remove every frame with this ID. Equivalent to setId3v2Frames(id, []). */
  removeId3v2Frames(id: string): void;

  /**
   * Get unsynchronized lyrics (ID3v2 USLT / Vorbis LYRICS). Returned identically
   * on both backends; `description`/`language` are not round-tripped (text-only).
   */
  getLyrics(): UnsyncedLyrics[];

  /** Set unsynchronized lyrics (replaces all existing). Pass `[]` to clear. */
  setLyrics(lyrics: UnsyncedLyrics[]): void;

  /**
   * Detect spurious ID3v1/ID3v2 tags on a FLAC file. Returns
   * `{ v1: false, v2: false }` for non-FLAC files (their ID3 tags, if any,
   * are the native format and should not be stripped).
   */
  hasId3Tags(): { v1: boolean; v2: boolean };

  /**
   * Remove ID3v1 and/or ID3v2 tags from a FLAC file, preserving Vorbis
   * Comments and audio. No-op on non-FLAC files. Defaults to stripping both.
   */
  stripId3Tags(opts?: { v1?: boolean; v2?: boolean }): void;

  /** Release all resources associated with this file. */
  dispose(): void;

  /** Enable `using file = ...` for automatic cleanup. */
  [Symbol.dispose](): void;
}

/**
 * An AudioFile narrowed to a specific format, constraining getProperty/setProperty
 * to only accept property keys valid for that format's tag system.
 *
 * Note: The string-accepting overloads are intentionally removed. If you need
 * arbitrary string keys (e.g. custom tags), use the un-narrowed AudioFile reference.
 */
export interface TypedAudioFile<F extends FileType> extends Omit<
  AudioFile,
  "getProperty" | "setProperty" | "removeProperty" | "audioProperties"
> {
  getFormat(): F;

  audioProperties(): TypedAudioProperties<F> | undefined;

  getProperty<K extends FormatPropertyKey<F>>(
    key: K,
  ): import("../constants.ts").PropertyValue<K>[] | undefined;

  setProperty<K extends FormatPropertyKey<F>>(
    key: K,
    value: import("../constants.ts").PropertyValue<K>,
  ): void;

  removeProperty<K extends FormatPropertyKey<F>>(key: K): void;
}
