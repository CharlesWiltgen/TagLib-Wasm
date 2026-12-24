/**
 * @fileoverview WebAssembly module interface types for Emscripten
 */

import type { PropertyEditOptions } from "./taglib/property-merge.ts";
import type {
  PropertyInput,
  RawMP4FreeformItem,
  TagWriteResult,
} from "./types/tags.ts";
import type { SaveOptions } from "./types/save-options.ts";
import type { FileIdentity } from "./utils/file-identity.ts";
import type { FileContent } from "./utils/publish.ts";

/** Raw picture with numeric type as received from/sent to C++ boundary */
export interface RawPicture {
  mimeType: string;
  data: Uint8Array;
  type: number;
  description?: string;
}

/** Raw chapter as received from/sent across the C++ boundary. */
export interface RawChapter {
  startTimeMs: number;
  endTimeMs?: number;
  title?: string;
  id?: string;
  source?: string;
}

/**
 * Raw unsynchronized-lyrics entry as carried across the backend boundary.
 * Both backends persist `text` only: lyrics ride the text "LYRICS" PropertyMap
 * key (TagLib has no LYRICS *complex* property), so `description`/`language` are
 * kept in-memory for the current handle but are NOT written to the file and read
 * back as `""` (taglib-gq9). Full structured USLT is a possible future addition.
 */
export interface RawLyrics {
  text: string;
  description: string;
  language: string;
}

/** Raw SYLT frame as carried across the C++ boundary (numeric enums). */
export interface RawSynchronizedLyrics {
  language: string;
  /** Omitted when the frame description is empty. */
  description?: string;
  type: number;
  timestampFormat: number;
  lines: { timeMs: number; text: string }[];
}

/** Raw ETCO frame as carried across the C++ boundary (numeric enums). */
export interface RawEventTimingCodes {
  timestampFormat: number;
  events: { timeMs: number; type: number }[];
}

/** Raw ID3v2 frame: body bytes without the 10-byte header. @see taglib-b67 */
export interface RawId3v2Frame {
  /** 4-character frame ID, e.g. "TIT2", "TXXX", "RGAD" */
  id: string;
  /** Frame body bytes (no header) */
  data: Uint8Array;
  /** Frame header flags (v2.4 bytes 8-9), when present on read */
  flags?: number;
}

// Basic Emscripten module interface
export interface EmscriptenModule {
  // Memory
  HEAP8: Int8Array;
  HEAP16: Int16Array;
  HEAP32: Int32Array;
  HEAPU8: Uint8Array;
  HEAPU16: Uint16Array;
  HEAPU32: Uint32Array;
  HEAPF32: Float32Array;
  HEAPF64: Float64Array;
  wasmMemory?: WebAssembly.Memory;

  // Memory management
  _malloc(size: number): number;
  _free(ptr: number): void;
  _realloc?(ptr: number, newSize: number): number;
  // String conversion
  ccall?(
    ident: string,
    returnType: string,
    argTypes: string[],
    args: any[],
  ): any;
  cwrap?(
    ident: string,
    returnType: string,
    argTypes: string[],
  ): (...args: any[]) => any;

  UTF8ToString?(ptr: number): string;
  stringToUTF8?(str: string, ptr: number, maxBytes: number): number;
  lengthBytesUTF8?(str: string): number;

  addFunction?(func: any): number;
  removeFunction?(funcPtr: number): void;

  // File system (if enabled)
  FS?: any;

  // Runtime
  ready?: Promise<EmscriptenModule>;
  then?(callback: (module: EmscriptenModule) => void): void;
  onRuntimeInitialized?: () => void;
}

/** What FileHandle.holds() can tell (src/capi/taglib_holds.h). */
export type HeldMetadata =
  | "pictures"
  | "ratings"
  | "bext"
  | "ixml"
  | "otherComments"
  | `mp4:${string}`;

// Embind class interfaces
export interface FileHandle {
  loadFromBuffer(data: Uint8Array, filenameHint?: string): boolean;
  /**
   * An opaque reference to this handle's established native class, for
   * another handle's loadFromBufferLike.
   */
  nativeClass?(): unknown;
  /**
   * Load complete bytes with the native class `nativeClass` (from another
   * handle's nativeClass()) instead of running selection: a partial save's
   * replay keeps the class its window chose.
   */
  loadFromBufferLike?(data: Uint8Array, nativeClass: unknown): boolean;
  /** loadPartial with the native class `nativeClass` (a settle after save). */
  loadPartialLike?(
    head: Uint8Array,
    tail: Uint8Array,
    totalSize: number,
    nativeClass: unknown,
  ): boolean;
  loadFromPath?(path: string, size?: number): boolean;
  /**
   * The content of a handle opened by path (WASI): the file on disk, with what the last
   * save() rendered into it. Undefined for a handle that has its bytes in memory.
   */
  pathContent?(): FileContent | undefined;
  /** That content was written into the file of the handle, which has all of it now. */
  settleSource?(): void;
  /**
   * Load a partial handle from its header and footer windows plus the real
   * source length. The window stream exposes the true file length and tail
   * offsets for reads; a partial save re-reads the complete source, replays
   * the accepted edits on a fresh full handle, and saves that.
   */
  loadPartial?(
    head: Uint8Array,
    tail: Uint8Array,
    totalSize: number,
    filenameHint?: string,
  ): boolean;
  isValid(): boolean;
  /**
   * Save into the bytes in memory. A failure throws: SAVE_REFUSED left the handle as
   * it was, and after any other it is to be invalidated.
   */
  save(options?: SaveOptions): void;
  /** Whether an edit since the last save changed anything. */
  isEdited(): boolean;
  getFormat(): string;
  getProperties(): Record<string, string[]>;
  /** The keys that are not stored in full or are left out, as `props` spells them. */
  setProperties(
    props: PropertyInput,
    options?: PropertyEditOptions,
  ): TagWriteResult;
  getProperty(key: string): string;
  setProperty(key: string, value: string): void;
  isMP4(): boolean;
  getMP4Item(key: string): string;
  setMP4Item(key: string, value: string): void;
  removeMP4Item(key: string): void;
  getMP4FreeformItems?(): RawMP4FreeformItem[];
  setMP4FreeformItems?(items: readonly RawMP4FreeformItem[]): void;
  getAudioProperties(): import("./types.ts").AudioProperties | null;
  getBuffer(): Uint8Array;
  /** Byte length of the extractable buffer; a native size query for save(). */
  getBufferSize(): number;
  getPictures(): RawPicture[];
  setPictures(pictures: RawPicture[]): void;
  addPicture(picture: RawPicture): void;
  replacePictureByType(picture: RawPicture): void;
  removePictures(): void;
  getChapters(): RawChapter[];
  setChapters(chapters: RawChapter[], mp4ChapterStyle: string): void;
  getSynchronizedLyrics(): RawSynchronizedLyrics[];
  setSynchronizedLyrics(entries: RawSynchronizedLyrics[]): void;
  /** The tag's ETCO frame, or undefined when absent. */
  getEventTimingCodes(): RawEventTimingCodes | undefined;
  /** Replace the ETCO frame; null removes it. */
  setEventTimingCodes(codes: RawEventTimingCodes | null): void;
  getBextData(): Uint8Array | undefined;
  setBextData(data: Uint8Array | null): void;
  getIxml(): string | undefined;
  setIxml(data: string | null): void;
  /** Remove a FLAC's Vorbis comments behind the first, which no read shows. */
  removeOtherComments(): void;
  getRatings(): { rating: number; email: string; counter: number }[];
  setRatings(
    ratings: { rating: number; email?: string; counter?: number }[],
  ): void;
  getLyrics(): RawLyrics[];
  setLyrics(lyrics: RawLyrics[]): void;
  /** Raw ID3v2 frames; id "" = all frames (MP3 only). */
  getId3v2Frames(id: string): RawId3v2Frame[];
  /** Replace ALL frames with this ID (per-ID list replace). */
  setId3v2Frames(id: string, data: Uint8Array[]): void;
  /** Remove all frames with this ID. */
  removeId3v2Frames(id: string): void;
  hasId3Tags(): { v1: boolean; v2: boolean };
  /** Whether a removal would find this, also where no getter shows it. */
  holds(what: HeldMetadata): boolean;
  stripId3Tags(opts: { v1: boolean; v2: boolean }): void;
  destroy(): void;
  /** Drop the parsed file: only a failed save settles the handle this way. */
  invalidate?(): void;
}

/**
 * Branded, library-owned file handle (taglib-0te).
 *
 * Only the wrap boundaries produce this type: the WASI adapter's
 * createFileHandle and wrapEmbindHandle. A raw {@link FileHandle} (e.g. a
 * naked Embind handle) is NOT a WasmFileHandle, so it cannot be passed into
 * the AudioFile or save paths — the brand prevents mixing raw handles with
 * library-owned ones.
 */
export type WasmFileHandle = FileHandle & {
  readonly __brand: "WasmFileHandle";
};

/**
 * TagLib WebAssembly module interface.
 * Provides access to Embind classes and low-level C-style functions.
 * @internal Most users should use {@link TagLib} instead of accessing this directly.
 */
export interface TagLibModule extends Omit<EmscriptenModule, "then"> {
  /** Whether this module uses the WASI backend (vs Emscripten) */
  isWasi?: boolean;

  /** @internal Embind FileHandle class constructor */
  FileHandle: new () => FileHandle;
  /** @internal Create a new (raw) file handle for audio file operations */
  createFileHandle(): FileHandle;

  /**
   * @internal Embind function: take the table of each property's spellings
   * (src/runtime/property-spellings.ts). False when it is malformed.
   */
  setPropertySpellings?(table: Uint8Array): boolean;

  /** @internal The extensions of the files that TagLib opens, one space between. */
  fileExtensions(): string;

  /** @internal Embind function: returns TagLib version (e.g. "2.2.1") */
  getVersion?(): string;

  /** @internal WASI adapter: returns TagLib version (e.g. "2.2.1") */
  version?(): string;

  /**
   * @internal WASI path mode: open an audio file by path through the shared
   * native selector and bind the live handle to the actual opened descriptor's
   * generation (verified against `expectedIdentity` when supplied). Absent on
   * Emscripten, which reads a path into memory and validates it as a buffer.
   */
  loadAudioPath?(
    wasiPath: string,
    displayPath: string,
    expectedIdentity?: FileIdentity,
  ): Promise<AudioPathOpenResult>;
}

/** The opened handle and the descriptor generation it actually bound to. */
export type AudioPathOpenResult = {
  readonly handle: WasmFileHandle;
  readonly identity?: FileIdentity;
  /** The generation of the descriptor now, whatever has become of the path. */
  readonly currentIdentity: () => FileIdentity | undefined;
};

// Module loading function removed for modular imports
