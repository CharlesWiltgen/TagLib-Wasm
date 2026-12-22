import type { SaveOptions } from "../types/save-options.ts";
import type {
  AudioProperties,
  FileType,
  MP4FreeformItem,
  Picture,
  PropertyInput,
  PropertyWriteOptions,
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
import type { PropertyKey, PropertyValue } from "../constants.ts";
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
   * Scalar reads and writes forward directly to TagLib's `Tag` accessors
   * (`tag()->title()`, `tag()->setTitle()`, ...), including TagLib's tag-union
   * semantics on formats that carry more than one tag.
   */
  tag(): MutableTag;

  /** Get audio properties (duration, bitrate, sample rate, etc). */
  audioProperties(): AudioProperties | undefined;

  /**
   * Get every property that has a text value; no list and no value is empty.
   * A field that is empty, encrypted or not text doesn't appear; for ID3v2,
   * {@link getId3v2Frames} finds it. For a file with several tags (MP3's ID3v2,
   * APEv2 and ID3v1; FLAC's Xiph comment, ID3v2 and ID3v1; WAV's ID3v2 and
   * RIFF INFO; DSDIFF's ID3v2 and DIIN) each key takes the first tag in
   * TagLib's read order that holds a value, so a value held only in a
   * secondary tag is reported too.
   */
  properties(): PropertyMap;

  /**
   * Apply a partial property map: named keys are replaced, an empty list or
   * string removes a key, a string is one value, and every key the map omits is left as it is, byte for
   * byte. Editing a field replaces or removes every native spelling of it
   * (read aliases resolve to the canonical key). Each tag TagLib's own
   * `File::setProperties()` would write takes only the named keys, through
   * that tag's API; a removal also reaches the file's other tags.
   *
   * @returns The keys whose values no tag of the file holds, or none holds in
   *   full, as the map spells them; empty when everything is stored. A MOD file
   *   has no artist, and an MP4 file keeps the BPM it had when the new one is
   *   70000. Everything else in the map is written.
   * @throws {TagLibError} With `{ strict: true }`, code `PROPERTY_NOT_STORED` when
   *   a key would be returned; then nothing is written.
   */
  setProperties(
    properties: PropertyInput,
    options?: PropertyWriteOptions,
  ): string[];

  /**
   * Get a property's values by key (typed version).
   *
   * Returns ALL values as raw strings — tag reads are arrays (taglib-sip2);
   * the scalar convenience lives in the typed accessors (`tag().title`).
   * Boolean/numeric interpretation belongs to `ExtendedTag`/`readExtendedTag`.
   * `undefined` means there is no text value, as in {@link properties}. Use
   * `?.[0]` for the first value.
   */
  getProperty<K extends PropertyKey>(key: K): string[] | undefined;

  /**
   * Get a property's values by key (string version).
   *
   * Returns ALL values for the key — tag reads are arrays (taglib-sip2); the
   * scalar convenience lives in the typed accessors (`tag().title`). `undefined`
   * means there is no text value, as in {@link properties}. Use `?.[0]` for the
   * first value.
   */
  getProperty(key: string): string[] | undefined;

  /**
   * Set a single property value (typed version): a one-key
   * {@link setProperties} edit.
   * Boolean values are converted to the canonical `"1"`/`"0"` wire strings
   * before dispatch on both backends.
   */
  setProperty<K extends PropertyKey>(key: K, value: PropertyValue<K>): void;

  /** Set a single property value (string version). The read-modify-write form. */
  setProperty(key: string, value: string): void;

  /** Remove a single property by key. Equivalent to `setProperty(key, "")`. */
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
   * @throws {TagLibError} `UNSUPPORTED_OPERATION` if the file is not MP4/M4A
   */
  getMP4FreeformItems(): MP4FreeformItem[];

  /**
   * Replace every representable MP4 freeform item. The native collector
   * excludes empty/colon-bearing `mean`/`name` components, so those atoms are
   * outside the list's view. Equal mean/name/type entries are grouped into one
   * atom; an empty array clears every representable freeform item. Standard
   * MP4 atoms are unaffected. Each encoded value is limited to 1 MiB; a larger
   * value rejects the whole list before any atom changes.
   *
   * @throws {TagLibError} `UNSUPPORTED_OPERATION` if the file is not MP4/M4A
   * @throws {TagLibError} `INVALID_ARGUMENT` if an item is malformed
   */
  setMP4FreeformItems(items: readonly MP4FreeformItem[]): void;

  /**
   * Save all changes. For a buffer-opened handle the modified bytes are written
   * in memory (read them with `getFileBuffer()`); for a path-opened handle the
   * file at its source path is rewritten. A successful save settles the handle
   * to the representation TagLib rendered. Once rendering starts, any save
   * failure settles the handle to an invalid state; a failure before rendering
   * (for example a changed-source rejection) leaves it unchanged. Once
   * invalidated, every later `save()` and `saveToFile()` rejects immediately
   * until the file is reopened. Calling `save()` while any `saveToFile()` is in
   * flight throws, and overlapping `saveToFile()` calls are serialized in
   * order.
   * @param options - MP3/ID3 save controls; ignored for other formats.
   * @returns Always `true`: a save that did not happen throws.
   * @throws {TagLibError} `SAVE_REFUSED` when nothing was written and the file can still
   *   be used, `SAVE_FAILED` when it must be reopened, and the codes of the category
   *   `file`.
   */
  save(options?: SaveOptions): true;

  /**
   * Get the current file data as a buffer, including any modifications.
   * @throws {TagLibError} `INVALID_ARGUMENT` (`partial`) if the file was opened in part,
   * or a code of the category `file` if it lives on disk (WASI path mode) and cannot
   * be read back. It never returns an empty buffer on failure.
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
   * Other formats throw `UNSUPPORTED_OPERATION`.
   *
   * @throws {TagLibError} A code of the category `file` if the file cannot be read,
   * or changed since it was opened.
   */
  mediaChecksum(options?: MediaChecksumOptions): Promise<MediaChecksum>;

  /**
   * Save all changes to a file on disk.
   *
   * A full handle saves its live file object directly: in place through a
   * verified temporary sibling, or to a different destination with the source
   * untouched; a WASI path-backed handle detaches into private bytes first.
   * When the destination has hard links, it is rewritten in place through a
   * descriptor whose inode identity is verified first instead of being renamed
   * over (non-atomic by design: a failure partway through can leave partial
   * bytes visible through every link). An absent destination is published with
   * a no-replace hard link, so a file that appears at the destination before
   * the link commits aborts the save without being overwritten. A
   * partially loaded handle re-reads the complete source and replays the edits
   * it accepted onto a fresh full handle, then publishes the result the
   * same way. The source identity captured at open is checked before
   * publishing (including a path-backed save-as, whose detach reads the source
   * stream, re-checked after detach). The destination is resolved once and its
   * expected identity, resolved target, parent directory and exact link count
   * are revalidated immediately before the write commits (a retargeted
   * symlink, replaced destination or changed hard-link count aborts without
   * writing); no await separates those checks from the commit, though a
   * replacement made by another process after the final check remains an
   * OS-level race. Publication returns the committed
   * file identity (the identity the handle settles to), and a successful save
   * settles the handle to it (a save-as leaves the handle describing the
   * rendered bytes while still keeping the
   * open-time source identity and recording the source path, so a later
   * `save()` writes the source only if it has not changed since open); an
   * intentionally lossy export (for example `{ id3v2Version: 3 }`) therefore
   * reads back normalized.
   *
   * Once rendering starts, any failure (including a failed partial fresh render
   * or a failed publication) settles the handle to an invalid state and
   * requires reopening; an invalid handle rejects every later `save()` and
   * `saveToFile()` immediately. Failures before rendering (target validation,
   * source re-read, or applying the accepted edits onto a fresh handle) leave
   * the handle at its pre-save state, except a source-generation mismatch
   * detected after a path-backed handle detaches: the detached stream is no
   * longer trusted, so the handle is invalidated. Overlapping
   * `saveToFile()` calls apply in call order, also to one file under several
   * names (a new file on a case-insensitive disk under one spelling only), and
   * `save()` throws while any `saveToFile()` is in flight. It throws
   * `FILE_CHANGED` when anything but an earlier save of this handle changed the
   * source since it was opened, or the destination before commit, and another code
   * of the category `file` when either cannot be read or written.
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
   * Before `save()` this reports the live TagLib object's view, not the
   * on-disk state (WASI projects the live object, Emscripten returns TagLib's
   * normalized view). Only values read after reopening the saved bytes are
   * contractual.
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
   * `UNSUPPORTED_OPERATION` on a format with no picture-capable tag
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
   * and is discarded when occupied. Throws `UNSUPPORTED_OPERATION` on
   * formats with no picture storage (see `setPictures()`).
   */
  addPicture(picture: Picture): void;

  /** Remove all pictures from the audio file. A no-op success on every format. */
  removePictures(): void;

  /**
   * Get all chapter markers, ordered by start time. Empty array if the file
   * has none. Read from ID3v2 CHAP frames (MP3 and ADTS/raw AAC) or, for MP4,
   * QuickTime chapter tracks (preferred) or Nero `chpl` atoms.
   */
  getChapters(): import("../types/chapters.ts").Chapter[];

  /**
   * Replace all chapter markers in the file with `chapters`. Only MP3 and
   * ADTS/raw AAC (ID3v2 CHAP) and MP4 are supported; other formats throw. An
   * ID3v2 chapter whose `id` is in the list keeps what else it holds, such as
   * a picture or a link. See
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

  /** Encode and write a `bext` chunk. Throws `UNSUPPORTED_OPERATION` for non-WAV/FLAC. */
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
   * Raw ID3v2 frame bodies by frame ID (every format with an ID3v2 tag:
   * MP3, ADTS AAC, FLAC, WAV, AIFF, DSF, DSDIFF, TrueAudio) — the escape
   * hatch for vendor/unmodeled frames (RGAD, NCON, SYTC, custom TXXX...). Raw
   * reads report the live tag, including typed edits made before save. Frames
   * are built with TagLib's frame factory: a modeled ID (TIT2, COMM, APIC, …)
   * becomes that real frame type, so typed getters see it immediately and a
   * save renders it through TagLib (bytes may be normalized); an unmodeled ID
   * stays an unknown frame and its bytes round-trip verbatim. Raw and typed
   * writes operate on the same live tag, so for the same frame ID the later
   * write wins. Frames with compression/encryption flags are not supported for
   * write. An encrypted or grouped frame keeps its bytes. A save throws only when
   * that frame would have to be written anew, for example when the tag changes
   * version.
   */
  getId3v2Frames(id?: string): Id3v2Frame[];

  /**
   * Replace ALL frames carrying `id` with the given bodies (per-ID list
   * replace; empty array removes them all). Modeled IDs are constructed with
   * TagLib's frame factory; bytes round-trip verbatim for IDs TagLib does not
   * model. Formats as for getId3v2Frames.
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
   * Remove ID3v1 and/or ID3v2 tags from a FLAC file. Properties and lyrics
   * that only a removed tag holds move to the Vorbis comment first, so
   * {@link properties} shows the same. No-op on non-FLAC files. Defaults to
   * stripping both.
   *
   * @throws {@link TagLibError} with the code `PROPERTY_NOT_STORED`, before anything
   * changes, when only the ID3v2 tag has a value under a name that a Vorbis comment
   * cannot have, such as `GRÖßE`. Store the value under another name, or remove it.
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

  getProperty<K extends FormatPropertyKey<F>>(key: K): string[] | undefined;

  setProperty<K extends FormatPropertyKey<F>>(
    key: K,
    value: PropertyValue<K>,
  ): void;

  removeProperty<K extends FormatPropertyKey<F>>(key: K): void;
}
