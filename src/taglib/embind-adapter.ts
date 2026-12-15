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
  RenderOutcome,
  WasmFileHandle,
} from "../wasm.ts";
import type { BasicTagData, RawMP4FreeformItem } from "../types/tags.ts";
import { ID3V1_SAVE_MODES, type SaveOptions } from "../types/save-options.ts";
import { BASIC_WIRE_KEYS, basicTagStrings } from "../utils/basic-tag.ts";
import { freeformAtomEdits } from "./mp4-atom-writes.ts";
import {
  createLiveWriteEngine,
  type LiveWriteHost,
} from "./live-write-engine.ts";
import type {
  AudioCodec,
  AudioProperties,
  BitrateMode,
  ContainerFormat,
  MpegAudioProperties,
} from "../types.ts";
import { MetadataError } from "../errors.ts";

/** An atom edit C++ could not represent as a string item; never silent. */
function assertAtomEdit(edited: boolean, key: string): void {
  if (!edited) {
    throw new MetadataError(
      "write",
      `MP4 atom "${key}" cannot be represented as a string item`,
    );
  }
}

/** @internal Type guard for `BitrateMode` strings emitted by the Embind layer. */
function isValidBitrateMode(value: string): value is BitrateMode {
  return value === "CBR" || value === "VBR" || value === "ABR";
}

/** @internal Embind-generated TagWrapper — methods on C++ prototype. */
interface EmbindTagWrapper {
  /** Embind class instances own a native copy; release it when done. */
  delete(): void;
  title(): string;
  artist(): string;
  album(): string;
  comment(): string;
  genre(): string;
  year(): number;
  track(): number;
  setTitle(v: string): boolean;
  setArtist(v: string): boolean;
  setAlbum(v: string): boolean;
  setComment(v: string): boolean;
  setGenre(v: string): boolean;
  setYear(v: number): boolean;
  setTrack(v: number): boolean;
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
  /** Load a partial handle's header/footer windows and real file length. */
  loadPartial(head: Uint8Array, tail: Uint8Array, totalSize: number): boolean;
  save(): boolean;
  saveWithId3Options?(version: number, mode: number): boolean;
  lastSaveError?(): string;
  getBufferSize(): number;
  getTag(): EmbindTagWrapper;
  getAudioProperties(): EmbindAudioPropertiesWrapper | null;
  getMP4Item(key: string): string;
  /** TagLib's property key for a standard atom, or "" when unmapped. */
  getMP4ItemProperty?(key: string): string;
  /** False when the atom has no string item form; the wrapper throws. */
  setMP4Item(key: string, value: string): boolean;
  removeMP4Item(key: string): boolean;
  /** One exact-atom edit; false when C++ cannot represent it as a string item. */
  applyMP4AtomEdit(
    key: string,
    type: number,
    values: readonly Uint8Array[],
  ): boolean;
  /** Apply a complete atom-edit vector atomically (validate all, then apply). */
  applyMP4AtomEdits(
    edits: readonly (readonly [string, number, readonly Uint8Array[]])[],
  ): boolean;
  /** Property keys the physical owner accepted in the last write. */
  lastAcceptedProperties?(): string[];
  /** Apply only the named MP4 property fields (the written-fields delta). */
  applyMP4PropertyFields(properties: Record<string, string[]>): boolean;
  getMP4FreeformItems(): RawMP4FreeformItem[];
  isMP4(): boolean;
  setChapters(chapters: RawChapter[], mp4ChapterStyle: string): boolean;
  writeComment(value: string): boolean;
  [key: string]: unknown;
}

/** Embind's raw PropertyMap accessors; setProperties sends a delta. */
type RawPropertyMapHandle = {
  getProperties(): Record<string, string[]>;
  setProperties(properties: Record<string, string[]>): boolean;
  isMP4(): boolean;
};

/** @internal Wrap an Embind FileHandle with a Proxy for the data-oriented interface. */
export function wrapEmbindHandle(raw: EmbindFileHandle): WasmFileHandle {
  // Mirrors WasiFileHandle.destroyed: destroy() is idempotent, and the flag
  // makes the released state observable for parity tests (taglib-t4sn).
  let destroyed = false;

  const rawProperties = raw as unknown as RawPropertyMapHandle;
  const writes = createLiveWriteEngine({
    isMP4: () => raw.isMP4(),
    getRawProperties: () => rawProperties.getProperties(),
    applyMP4PropertyFields: (fields) => raw.applyMP4PropertyFields(fields),
    mergeProperties: (next) => rawProperties.setProperties(next),
    writeTyped: (data) => {
      const tw = raw.getTag();
      try {
        let accepted = true;
        if (data.title !== undefined) {
          accepted = tw.setTitle(data.title) && accepted;
        }
        if (data.artist !== undefined) {
          accepted = tw.setArtist(data.artist) && accepted;
        }
        if (data.album !== undefined) {
          accepted = tw.setAlbum(data.album) && accepted;
        }
        // Route the typed comment through the native property delta so the
        // physical COMM owner applies it, matching WASI's write path.
        if (data.comment !== undefined) {
          accepted = raw.writeComment(data.comment) && accepted;
        }
        if (data.genre !== undefined) {
          accepted = tw.setGenre(data.genre) && accepted;
        }
        if (data.year !== undefined) {
          accepted = tw.setYear(data.year) && accepted;
        }
        if (data.track !== undefined) {
          accepted = tw.setTrack(data.track) && accepted;
        }
        return accepted;
      } finally {
        tw.delete();
      }
    },
    writeComment: (value) => raw.writeComment(value),
  } satisfies LiveWriteHost);

  const overrides: Record<string, unknown> = {
    loadFromBuffer(buffer: Uint8Array): boolean {
      return raw.loadFromBuffer(buffer);
    },
    loadPartial(
      head: Uint8Array,
      tail: Uint8Array,
      totalSize: number,
    ): boolean {
      return raw.loadPartial(head, tail, totalSize);
    },
    setProperties(update: Record<string, string[]>): boolean {
      return writes.setProperties(update);
    },
    setProperty(key: string, value: string): boolean {
      return writes.writeProperty(key, value);
    },
    setMP4Item(key: string, value: string): boolean {
      if (key === "rtng") {
        return writes.writeProperty("ITUNESADVISORY", value);
      }
      const edited = raw.setMP4Item(key, value);
      assertAtomEdit(edited, key);
      return edited;
    },
    removeMP4Item(key: string): boolean {
      if (key === "rtng") {
        return writes.writeProperty("ITUNESADVISORY", "");
      }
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
      if (edits.length === 0) return true;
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
            options.id3v2Version === 3 ? 3 : 4,
            options.id3v1 === undefined
              ? ID3V1_SAVE_MODES.write
              : ID3V1_SAVE_MODES[options.id3v1],
          );
        }
      } catch (error) {
        return { status: "failed", error };
      }
      if (ok) return { status: "saved" };
      const message = raw.lastSaveError?.();
      if (typeof message === "string" && message.length > 0) {
        return { status: "refused", message };
      }
      return { status: "failed", error: undefined };
    },
    getTagData(): BasicTagData {
      const tw = raw.getTag();
      let year: number;
      let track: number;
      try {
        year = tw.year();
        track = tw.track();
      } finally {
        tw.delete();
      }
      // Every scalar field is the property map's first value, as WASI reads
      // it: the scalar view must not depend on which backend is in use
      // (taglib-6ubi.14). Tag accessors join multi-values ("T1 / T2") and
      // Tag::comment() falls back to the first DESCRIBED frame, so an echoed
      // read could collapse a field or store iTunNORM's hex as the comment.
      const properties = (
        raw as unknown as RawPropertyMapHandle
      ).getProperties();
      return {
        ...basicTagStrings((field) => properties[BASIC_WIRE_KEYS[field]]),
        year,
        track,
      };
    },
    setTagData(data: Partial<BasicTagData>): boolean {
      return writes.setTagData(data);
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
      return writes.setLyrics(lyrics);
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
          ...(isValidBitrateMode(bitrateMode) ? { bitrateMode } : {}),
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
      return callable;
    },
  }) as unknown as WasmFileHandle;
  return proxy;
}
