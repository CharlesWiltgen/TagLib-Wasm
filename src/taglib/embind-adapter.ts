/**
 * @fileoverview Adapts Embind-generated FileHandle to the data-oriented interface.
 *
 * Embind objects store methods on the prototype, so `{ ...raw }` won't copy them.
 * A Proxy forwards all property access to the raw Embind object by default,
 * overriding the data-oriented surface (tag, MP4-item, write, save, destroy and
 * invalidating verbs) while leaving exact-atom methods on the raw object.
 */

import type {
  FileHandle,
  RawChapter,
  RawLyrics,
  RawPicture,
  RenderOutcome,
  WasmFileHandle,
} from "../wasm.ts";
import type {
  PropertyInput,
  PropertyWriteOptions,
  RawMP4FreeformItem,
} from "../types/tags.ts";
import {
  ID3V1_SAVE_MODES,
  ID3V1_UPDATE,
  type SaveOptions,
} from "../types/save-options.ts";
import { isMutationMethod } from "./partial-edits.ts";
import { runPropertyEdit } from "./property-merge.ts";
import { freeformAtomEdits } from "./mp4-atom-writes.ts";
import type {
  AudioCodec,
  AudioProperties,
  BitrateMode,
  ContainerFormat,
  MpegAudioProperties,
} from "../types.ts";
import { InvalidFormatError, MetadataError } from "../errors.ts";
import { isBitrateMode } from "../utils/bitrate-mode.ts";

/** An atom edit C++ could not represent as a string item; never silent. */
function assertAtomEdit(edited: boolean, key: string): void {
  if (!edited) {
    throw new MetadataError(
      "write",
      `MP4 atom "${key}" cannot be represented as a string item`,
    );
  }
}

/** @internal Embind-generated AudioPropertiesWrapper — methods on C++ prototype. */
interface EmbindAudioPropertiesWrapper {
  /** Embind class instances own a native copy; release it when done. */
  delete(): void;
  lengthInSeconds(): number;
  lengthInMilliseconds(): number;
  bitrate(): number;
  sampleRate(): number;
  channels(): number;
  bitsPerSample(): number;
  codec(): string;
  codecId(): string;
  containerFormat(): string;
  isLossless(): boolean;
  mpegVersion(): number;
  mpegLayer(): number;
  isEncrypted(): boolean;
  formatVersion(): number;
  bitrateMode(): string;
  mpeg(): MpegAudioProperties | undefined;
  outputGainDb(): number;
}

/** @internal The raw Embind FileHandle before adaptation. */
export interface EmbindFileHandle {
  /** The raw pointer owns a C++ FileHandle; delete() frees it. */
  delete(): void;
  /** Releases the parsed file and stream (the object stays until delete). */
  destroy(): void;
  loadFromBuffer(buffer: Uint8Array): boolean;
  loadFromBufferNamed?(buffer: Uint8Array, filenameHint: string): boolean;
  /** Load a partial handle's header/footer windows and real file length. */
  loadPartial(head: Uint8Array, tail: Uint8Array, totalSize: number): boolean;
  /**
   * Why the last load selected no file class: the native tie message when
   * the content is a valid file of several formats (owner decision D1), or "".
   */
  getOpenFailure?(): string;
  loadFromBufferLike?(buffer: Uint8Array, like: EmbindFileHandle): boolean;
  loadPartialLike?(
    head: Uint8Array,
    tail: Uint8Array,
    totalSize: number,
    like: EmbindFileHandle,
  ): boolean;
  loadPartialNamed?(
    head: Uint8Array,
    tail: Uint8Array,
    totalSize: number,
    filenameHint: string,
  ): boolean;
  save(): boolean;
  saveWithId3Options?(version: number, mode: number): boolean;
  lastSaveError?(): string;
  getBufferSize(): number;
  getAudioProperties(): EmbindAudioPropertiesWrapper | null;
  getMP4Item(key: string): string;
  /** False when the atom has no string item form; the wrapper throws. */
  setMP4Item(key: string, value: string): boolean;
  removeMP4Item(key: string): boolean;
  /** Apply a complete atom-edit vector atomically (validate all, then apply). */
  applyMP4AtomEdits(
    edits: readonly (readonly [string, number, readonly Uint8Array[]])[],
  ): boolean;
  getMP4FreeformItems(): RawMP4FreeformItem[];
  isMP4(): boolean;
  setChapters(chapters: RawChapter[], mp4ChapterStyle: string): boolean;
  [key: string]: unknown;
}

/** Embind's raw property and picture writes; setProperties takes a patch. */
type RawPropertyMapHandle = {
  getProperties(): Record<string, string[]>;
  /** The encoded outcome; null when the patch did not go through. */
  setProperties(patch: Uint8Array): Uint8Array | null;
  setPictures(pictures: RawPicture[]): boolean;
  removePictures(): boolean;
  /** Whether the last setPictures() changed anything. */
  lastWriteChanged(): boolean;
  isMP4(): boolean;
  getFormat(): string;
};

/** @internal Wrap an Embind FileHandle with a Proxy for the data-oriented interface. */
export function wrapEmbindHandle(raw: EmbindFileHandle): WasmFileHandle {
  /** A failed load stays `false` unless the content was a genuine tie. */
  const throwIfAmbiguous = (size: number): false => {
    const why = raw.getOpenFailure?.() ?? "";
    if (why !== "") throw new InvalidFormatError(why, size);
    return false;
  };
  // Mirrors WasiFileHandle.destroyed: destroy() is idempotent, and the flag
  // makes the released state observable for parity tests (taglib-t4sn).
  let destroyed = false;
  let edited = false;
  let unchanged = false;

  const rawProperties = raw as unknown as RawPropertyMapHandle;
  // Raw setProperties takes the same MessagePack bytes as WASI and runs them
  // with the same C++ (src/capi/taglib_property_patch_decode.h). Null
  // means the patch was malformed (nothing applied) or the apply failed part
  // way; reads then report whatever the live file holds.
  const applyPropertyPatch = (
    update: PropertyInput,
    options?: PropertyWriteOptions,
  ): string[] => {
    const outcome = runPropertyEdit(
      update,
      options,
      () => rawProperties.getFormat(),
      (patch) => {
        const encoded = rawProperties.setProperties(patch);
        if (encoded !== null) return encoded;
        throw new MetadataError(
          "write",
          "Property write failed: the patch was malformed or could not be applied (Emscripten binding)",
        );
      },
    );
    unchanged = !outcome.changed;
    return outcome.notStored;
  };
  const setSingle = (key: string, value: string): boolean => {
    applyPropertyPatch({ [key]: value });
    return true;
  };

  const overrides: Record<string, unknown> = {
    loadFromBuffer(buffer: Uint8Array, filenameHint?: string): boolean {
      edited = false;
      const loaded =
        filenameHint !== undefined && raw.loadFromBufferNamed !== undefined
          ? raw.loadFromBufferNamed(buffer, filenameHint)
          : raw.loadFromBuffer(buffer);
      return loaded || throwIfAmbiguous(buffer.byteLength);
    },
    nativeClass(): unknown {
      return raw;
    },
    loadFromBufferLike(buffer: Uint8Array, nativeClass: unknown): boolean {
      edited = false;
      return (
        raw.loadFromBufferLike?.(buffer, nativeClass as EmbindFileHandle) ??
        false
      );
    },
    loadPartialLike(
      head: Uint8Array,
      tail: Uint8Array,
      totalSize: number,
      nativeClass: unknown,
    ): boolean {
      edited = false;
      return (
        raw.loadPartialLike?.(
          head,
          tail,
          totalSize,
          nativeClass as EmbindFileHandle,
        ) ?? false
      );
    },
    loadPartial(
      head: Uint8Array,
      tail: Uint8Array,
      totalSize: number,
      filenameHint?: string,
    ): boolean {
      edited = false;
      const loaded =
        filenameHint !== undefined && raw.loadPartialNamed !== undefined
          ? raw.loadPartialNamed(head, tail, totalSize, filenameHint)
          : raw.loadPartial(head, tail, totalSize);
      return loaded || throwIfAmbiguous(totalSize);
    },
    setProperties(
      update: PropertyInput,
      options?: PropertyWriteOptions,
    ): string[] {
      return applyPropertyPatch(update, options);
    },
    setProperty(key: string, value: string): boolean {
      return setSingle(key, value);
    },
    // The C++ tells whether the pictures changed (taglib-mfmy.80).
    setPictures(pictures: RawPicture[]): boolean {
      const stored = rawProperties.setPictures(pictures);
      unchanged = !rawProperties.lastWriteChanged();
      return stored;
    },
    removePictures(): boolean {
      const stored = rawProperties.removePictures();
      unchanged = !rawProperties.lastWriteChanged();
      return stored;
    },
    setMP4Item(key: string, value: string): boolean {
      const edited = raw.setMP4Item(key, value);
      assertAtomEdit(edited, key);
      return edited;
    },
    removeMP4Item(key: string): boolean {
      const edited = raw.removeMP4Item(key);
      assertAtomEdit(edited, key);
      return edited;
    },
    setMP4FreeformItems(items: readonly RawMP4FreeformItem[]): boolean {
      // Diff the live list into exact atom edits (taglib-6ubi.22): a
      // full-list write is a DIFF, never a replace-all. Atoms the reader
      // cannot represent (an empty mean/name) are absent from `previous`, so
      // they are never named here and the save cannot delete them. The whole
      // vector crosses as ONE native operation (validate all, then apply).
      const edits = freeformAtomEdits(raw.getMP4FreeformItems(), items);
      if (edits.length === 0) {
        unchanged = true;
        return true;
      }
      const applied = raw.applyMP4AtomEdits(
        edits.map((edit) => [edit.atom, edit.type, edit.values]),
      );
      if (!applied) {
        throw new MetadataError(
          "write",
          "MP4 freeform item list contains an atom that cannot be represented as a string item",
        );
      }
      return true;
    },
    save(options?: SaveOptions): RenderOutcome {
      // No options (or an empty object) keeps the historical save path.
      let ok: boolean;
      try {
        if (
          options === undefined ||
          (options.id3v2Version === undefined && options.id3v1 === undefined)
        ) {
          ok = raw.save();
        } else if (raw.saveWithId3Options === undefined) {
          ok = raw.save();
        } else {
          ok = raw.saveWithId3Options(
            options.id3v2Version ?? (edited ? 4 : 0),
            options.id3v1 === undefined
              ? ID3V1_UPDATE
              : ID3V1_SAVE_MODES[options.id3v1],
          );
        }
      } catch (error) {
        return { status: "failed", error };
      }
      if (ok) {
        edited = false;
        return { status: "saved" };
      }
      const message = raw.lastSaveError?.() ?? "";
      if (message !== "") return { status: "refused", message };
      return { status: "failed", error: undefined };
    },
    isEdited(): boolean {
      return edited;
    },
    getBextData(): Uint8Array | undefined {
      const v = (raw as unknown as { getBextData(): unknown }).getBextData();
      if (v === undefined || v === null) return undefined;
      const u8 =
        v instanceof Uint8Array ? v : new Uint8Array(v as ArrayLike<number>);
      return u8.length > 0 ? u8 : undefined;
    },
    setBextData(data: Uint8Array | null): boolean {
      (
        raw as unknown as { setBextData(d: Uint8Array | null): void }
      ).setBextData(data ?? null);
      return true;
    },
    getIxml(): string | undefined {
      const v = (raw as unknown as { getIxml(): unknown }).getIxml();
      return typeof v === "string" && v.length > 0 ? v : undefined;
    },
    setIxml(data: string | null): boolean {
      (raw as unknown as { setIxml(d: string | null): void }).setIxml(
        data ?? null,
      );
      return true;
    },
    // Emscripten exposes USLT only through the PropertyMap "LYRICS" key (no
    // dedicated Embind binding), so bridge get/setLyrics to get/setProperties.
    // Text only — language/description are not surfaced by the PropertyMap.
    getLyrics(): RawLyrics[] {
      const props = (
        raw as unknown as {
          getProperties(): Record<string, string[]>;
        }
      ).getProperties();
      return (props["LYRICS"] ?? []).map((text) => ({
        text,
        description: "",
        language: "",
      }));
    },
    setLyrics(lyrics: RawLyrics[]): boolean {
      const mp4 = raw.isMP4();
      const texts = lyrics
        .map((lyric) => lyric.text)
        .filter((text) => !mp4 || text !== "");
      applyPropertyPatch({ LYRICS: texts });
      return true;
    },
    // The ratings channel mirrors the RATING atom natively.
    setRatings(
      ratings: { rating: number; email?: string; counter?: number }[],
    ): boolean {
      const ratingsHandle = raw as unknown as {
        setRatings(v: typeof ratings): boolean;
      };
      return ratingsHandle.setRatings(ratings);
    },
    setId3v2Frames(id: string, data: Uint8Array[]): boolean {
      const handle = raw as unknown as {
        setId3v2Frames(id: string, data: Uint8Array[]): boolean;
      };
      return handle.setId3v2Frames(id, data);
    },
    removeId3v2Frames(id: string): boolean {
      const handle = raw as unknown as {
        removeId3v2Frames(id: string): boolean;
      };
      return handle.removeId3v2Frames(id);
    },
    hasId3Tags(): { v1: boolean; v2: boolean } {
      const v = (raw as unknown as { hasId3Tags(): unknown }).hasId3Tags();
      if (!v || typeof v !== "object") return { v1: false, v2: false };
      const o = v as { v1?: unknown; v2?: unknown };
      return { v1: o.v1 === true, v2: o.v2 === true };
    },
    stripId3Tags(opts: { v1: boolean; v2: boolean }): boolean {
      (
        raw as unknown as {
          stripId3Tags(o: { v1: boolean; v2: boolean }): void;
        }
      ).stripId3Tags(opts);
      return true;
    },
    setChapters(chapters: RawChapter[], mp4ChapterStyle: string): boolean {
      return raw.setChapters(chapters, mp4ChapterStyle);
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      raw.destroy();
      // destroy() releases the parsed file; delete() frees the raw FileHandle
      // itself (createFileHandle returns an ownership-transferring raw
      // pointer, so Embind installs no finalizer for it).
      raw.delete();
    },
    get destroyed(): boolean {
      return destroyed;
    },
    getMP4FreeformItems(): RawMP4FreeformItem[] {
      return raw.getMP4FreeformItems();
    },
    getAudioProperties(): AudioProperties | null {
      const pw = raw.getAudioProperties();
      if (!pw) return null;
      try {
        const containerFormat = (pw.containerFormat() ||
          "unknown") as ContainerFormat;
        const codec = (pw.codec() || "unknown") as AudioCodec;
        const codecId = pw.codecId();
        const mpegVersion = pw.mpegVersion();
        const formatVersion = pw.formatVersion();
        const bitrateMode = pw.bitrateMode();
        const mpeg = pw.mpeg();
        // isEncrypted: true is reported only for formats whose properties
        // carry the flag, so pass it through whatever the container; MP4/ASF
        // always report it, defaulting to false. The WASI adapter evaluates the
        // same way (taglib-rcz).
        const isEncrypted = pw.isEncrypted();
        return {
          duration: pw.lengthInSeconds(),
          durationMs: pw.lengthInMilliseconds(),
          bitrate: pw.bitrate(),
          sampleRate: pw.sampleRate(),
          channels: pw.channels(),
          bitsPerSample: pw.bitsPerSample(),
          codec,
          ...(codecId ? { codecId } : {}),
          containerFormat,
          isLossless: pw.isLossless(),
          ...(mpegVersion > 0
            ? { mpegVersion, mpegLayer: pw.mpegLayer() }
            : {}),
          ...(isEncrypted ||
          containerFormat === "MP4" ||
          containerFormat === "ASF"
            ? { isEncrypted }
            : {}),
          ...(formatVersion > 0 ? { formatVersion } : {}),
          ...(isBitrateMode(bitrateMode) ? { bitrateMode } : {}),
          ...(mpeg !== undefined ? { mpeg } : {}),
          // OpusHead gain exists only in an Ogg Opus stream. Gating on codec
          // alone fabricated outputGainDb: 0 for MP4 tracks once the MP4 codec
          // enum was mapped (the WASI side never emitted it there) —
          // taglib-kswf.
          ...(containerFormat === "OGG" && codec === "Opus"
            ? { outputGainDb: pw.outputGainDb() }
            : {}),
        };
      } finally {
        pw.delete();
      }
    },
  };

  // The brand is asserted exactly here: this is the single boundary where a
  // raw Embind handle becomes a library-owned WasmFileHandle (taglib-0te).
  const proxy = new Proxy(raw as unknown as FileHandle, {
    get(target, prop, receiver) {
      const resolved: unknown =
        prop in overrides
          ? overrides[prop as string]
          : Reflect.get(target, prop, receiver);
      const callable =
        typeof resolved === "function" && !(prop in overrides)
          ? (resolved as (...args: unknown[]) => unknown).bind(target)
          : resolved;
      if (typeof prop !== "string" || !isMutationMethod(prop)) return callable;
      return (...args: unknown[]): unknown => {
        unchanged = false;
        const result = (callable as (...a: unknown[]) => unknown)(...args);
        edited ||= !unchanged;
        return result;
      };
    },
  }) as unknown as WasmFileHandle;
  return proxy;
}
