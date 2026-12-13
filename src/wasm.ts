/**
 * @fileoverview WebAssembly module interface types for Emscripten
 */

import type { BasicTagData, RawMP4FreeformItem } from "./types/tags.ts";
import type { SaveOptions } from "./types/save-options.ts";
import type { MP4AtomEditAccessors } from "./types/mp4-atom-edits.ts";
import type {
  PairIntentTransfer,
  PairWriteUpdate,
} from "./utils/pair-intent.ts";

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

// Embind class interfaces
export interface FileHandle extends MP4AtomEditAccessors {
  loadFromBuffer(data: Uint8Array): boolean;
  loadFromPath?(path: string): boolean;
  /**
   * Reload the handle from the file an in-place save just committed, using
   * the source path the handle was opened with (the WASI namespace spelling,
   * not the host path). Returns false when the handle holds no path.
   */
  reloadFromCommitted?(): boolean;
  isValid(): boolean;
  save(options?: SaveOptions): boolean;
  getFormat(): string;
  getProperties(): Record<string, string[]>;
  setProperties(props: Record<string, string[]>): void;
  getProperty(key: string): string;
  setProperty(key: string, value: string): void;
  isMP4(): boolean;
  getMP4Item(key: string): string;
  setMP4Item(key: string, value: string): void;
  removeMP4Item(key: string): void;
  /**
   * Exact-atom existence in the raw item map (not the property slot): a
   * standard atom's read must not be answered by a freeform twin.
   */
  hasMP4Item?(key: string): boolean;
  /**
   * Apply one atom edit: no values removes the exact atom. Returns false for
   * an unrepresentable mapped atom (the JS wrapper never lets it throw).
   */
  applyMP4AtomEdit?(key: string, type: number, values: Uint8Array[]): boolean;
  /** @internal Test-only: TagLib's full atom -> property map as JSON. */
  getMP4AtomPropertyMap?(): string;
  getMP4FreeformItems?(): RawMP4FreeformItem[];
  /** Exact freeform atom names a write created (a write-time directive). */
  getMp4ItemNames?(): string[] | undefined;
  setMP4FreeformItems?(items: readonly RawMP4FreeformItem[]): void;
  getTagData(): BasicTagData;
  setTagData(data: Partial<BasicTagData>): void;
  /**
   * Stage one public operation's numeric pair components (plan §A3). Embind
   * stops applying pair keys at write time; WASI never rewrites its snapshot
   * for them. Both keep the slots until the save.
   */
  stagePairWrite?(update: PairWriteUpdate): void;
  /** The complete staged pair state, for a save-as/reconstruct transfer. */
  getPairIntent?(): PairIntentTransfer;
  /** Restore a transferred pair state (sequence relationships included). */
  setPairIntent?(transfer: PairIntentTransfer): void;
  /**
   * Whether an extra-state field changed since load or the last save:
   * undefined for a field the handle does not track. A reconstruct skips an
   * unchanged field and copies a changed one, even when it is empty.
   */
  isFieldDirty?(field: string): boolean | undefined;
  getAudioProperties(): import("./types.ts").AudioProperties | null;
  getBuffer(): Uint8Array;
  /**
   * Drop every pending write record after an EXTERNAL commit (a save-to-file
   * reconstruction of this handle's own source). Never reloads the snapshot.
   */
  settlePendingState?(): void;
  getPictures(): RawPicture[];
  setPictures(pictures: RawPicture[]): void;
  addPicture(picture: RawPicture): void;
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
  /**
   * WASI only: staged (unsaved) per-ID raw-frame replacements, for
   * save-reconstruct copying. Absent on Embind (writes apply immediately).
   */
  getStagedId3v2Frames?(): Record<string, Uint8Array[]> | undefined;
  /**
   * The pending FLAC ID3-strip directive, for save-reconstruct copying. WASI
   * holds it until the save consumes it; Embind applies the strip immediately
   * and mirrors the request here.
   */
  getStagedId3Strip?(): { v1: boolean; v2: boolean } | undefined;
  /** Replay a pending strip on a reconstruct target; OR-merged with any. */
  setStagedId3Strip?(opts: { v1: boolean; v2: boolean }): void;
  /**
   * Targeted writes a save/reconstruct must replay BEFORE the written-value
   * record: DSDIFF's DIIN copy keeps the last Latin-1-representable
   * title/artist when the final written value is excluded from it. `values`
   * empty is a clear. Both library handles implement it.
   */
  getDeferredTagWrites?(): { key: string; values: string[] }[] | undefined;
  hasId3Tags(): { v1: boolean; v2: boolean };
  stripId3Tags(opts: { v1: boolean; v2: boolean }): void;
  /**
   * Pending foreign-mean MP4 freeform atom removals (taglib-65nm), for
   * save-reconstruct copying. WASI carries the list in tagData; Embind applies
   * removals immediately, so its getter is undefined (nothing to copy).
   */
  getMp4ItemRemovals?(): string[] | undefined;
  setMp4ItemRemovals?(removals: string[]): void;
  getMp4ItemValues?(): Record<string, string> | undefined;
  setMp4ItemValues?(values: Record<string, string>): void;
  destroy(): void;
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

  /** @internal Embind function: returns TagLib version (e.g. "2.2.1") */
  getVersion?(): string;

  /** @internal WASI adapter: returns TagLib version (e.g. "2.2.1") */
  version?(): string;

  /**
   * @internal WASI path mode: load an audio file by path, refusing content the
   * boundary opened only because its extension named a format. A path resolves
   * by extension first and upstream's `MPEG::File` calls any bytes valid, so the
   * open alone cannot say whether anything was there, where a buffer of the same
   * bytes is refused (taglib-j9ld). Absent on Emscripten, which reads a path into
   * memory and validates it as a buffer.
   */
  loadAudioPath?(
    wasiPath: string,
    displayPath: string,
  ): Promise<WasmFileHandle>;
}

export interface WasmModule extends EmscriptenModule {
  // Alias for compatibility
  FileHandle?: new () => FileHandle;
  createFileHandle?(): FileHandle;
}

// Module loading function removed for modular imports
