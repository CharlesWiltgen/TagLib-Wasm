/**
 * @fileoverview Adapts Embind-generated FileHandle to the data-oriented interface.
 *
 * Embind objects store methods on the prototype, so `{ ...raw }` won't copy them.
 * A Proxy forwards all property access to the raw Embind object by default,
 * overriding only getTagData, setTagData, and getAudioProperties.
 */

import type { FileHandle, RawLyrics, WasmFileHandle } from "../wasm.ts";
import type { BasicTagData, RawMP4FreeformItem } from "../types/tags.ts";
import { ID3V1_SAVE_MODES, type SaveOptions } from "../types/save-options.ts";
import {
  fromTagLibKey,
  mp4FreeformAtomNames,
  toTagLibKey,
} from "../constants/properties.ts";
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
  title(): string;
  artist(): string;
  album(): string;
  comment(): string;
  genre(): string;
  year(): number;
  track(): number;
  setTitle(v: string): void;
  setArtist(v: string): void;
  setAlbum(v: string): void;
  setComment(v: string): void;
  setGenre(v: string): void;
  setYear(v: number): void;
  setTrack(v: number): void;
}

/** @internal Embind-generated AudioPropertiesWrapper — methods on C++ prototype. */
interface EmbindAudioPropertiesWrapper {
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
  save(): boolean;
  saveWithId3Options?(version: number, mode: number): boolean;
  getTag(): EmbindTagWrapper;
  getAudioProperties(): EmbindAudioPropertiesWrapper | null;
  getMP4Item(key: string): string;
  /** False when the atom has no string item form; the wrapper throws. */
  setMP4Item(key: string, value: string): boolean;
  removeMP4Item(key: string): boolean;
  getMP4FreeformItems(): RawMP4FreeformItem[];
  setMP4FreeformItems(items: readonly RawMP4FreeformItem[]): void;
  [key: string]: unknown;
}

/**
 * Setters of the extra-state channels a reconstruct copies. Embind applies each
 * write immediately; the dirty mark only tells a partial-load reconstruct which
 * channels the caller changed, so it does not re-apply the rest from the
 * partial handle's lossy copy.
 */
const CHANNEL_SETTERS: Readonly<Record<string, string>> = {
  setPictures: "pictures",
  addPicture: "pictures",
  removePictures: "pictures",
  setRatings: "ratings",
  setChapters: "chapters",
  setSynchronizedLyrics: "synchronizedLyrics",
  setEventTimingCodes: "eventTimingCodes",
  setBextData: "bextData",
  setIxml: "ixml",
};
const TRACKED_CHANNELS = new Set(Object.values(CHANNEL_SETTERS));

/** Embind's raw PropertyMap accessors, which replace the whole map. */
type RawPropertyMapHandle = {
  getProperties(): Record<string, string[]>;
  setProperties(properties: Record<string, string[]>): void;
  isMP4(): boolean;
};

/**
 * The key TagLib reports for a field's own mixed-case MP4 freeform atom
 * ("----:com.apple.iTunes:Acoustid Id" reads as ACOUSTID ID), if it has one.
 */
function mp4AtomReadKey(field: string): string | undefined {
  const [atom] = mp4FreeformAtomNames([field]);
  return atom?.slice(atom.lastIndexOf(":") + 1).toUpperCase();
}

/** The field a property key names, whatever its spelling (ALBUM ARTIST -> ALBUMARTIST). */
const fieldOf = (key: string): string => toTagLibKey(fromTagLibKey(key));

/**
 * Merge a partial map into the file's PropertyMap, as WASI does: named keys
 * change, omitted keys stay, an empty list removes. Embind's setProperties
 * replaces the whole map, so it gets the merged result.
 *
 * Untouched keys keep the file's own spelling (decision taglib-ry0r): renaming
 * them would move Picard's "Acoustid Id" atom to ACOUSTID_ID, or fold UPC and
 * EAN into one BARCODE. An update key removes EVERY spelling of its field
 * first, then writes under its own key, so a canonical update replaces an
 * aliased field and a raw-spelled one from a rebuild still matches. Removal
 * runs before any write, so an update carrying two spellings keeps both.
 *
 * On MP4 an edited field keeps the read key of its own mixed-case freeform
 * atom when the file holds it: the key names the atom, so writing Picard's
 * "ACOUSTID ID" as ACOUSTID_ID renamed its "Acoustid Id" atom. Only that
 * spelling: reusing an alias (a freeform "ALBUM ARTIST" beside aART) sent the
 * edit to the alias atom and away from the native one players read.
 *
 * A removed key must be absent rather than empty, or TagLib keeps an empty
 * item; ITUNESADVISORY is the exception, since the C++ write needs to see its
 * [] to drop the rtng atom the PropertyMap cannot see (taglib-an30).
 */
function mergeProperties(
  raw: RawPropertyMapHandle,
  update: Record<string, string[]>,
): void {
  const current = raw.getProperties();
  const next = { ...current };
  const isMP4 = raw.isMP4();
  const updatedFields = new Set(Object.keys(update).map(fieldOf));
  for (const key of Object.keys(next)) {
    if (updatedFields.has(fieldOf(key))) delete next[key];
  }
  for (const [key, values] of Object.entries(update)) {
    const atomKey = isMP4 ? mp4AtomReadKey(fieldOf(key)) : undefined;
    const target = atomKey !== undefined && atomKey in current ? atomKey : key;
    if (values.length > 0 || key === "ITUNESADVISORY") next[target] = values;
  }
  raw.setProperties(next);
}

/** @internal Wrap an Embind FileHandle with a Proxy for the data-oriented interface. */
export function wrapEmbindHandle(raw: EmbindFileHandle): WasmFileHandle {
  // taglib-b67 (C2): Embind applies raw frame writes immediately (no staging
  // buffer of its own), so getStagedId3v2Frames was undefined here — the
  // shared "id3v2Frames" extra-state-registry entry (which copies staged
  // writes across a save-as reconstruct) silently no-op'd on this backend.
  // Track writes in this closure so the registry entry works identically on
  // both backends; the underlying Embind handle still applies each write
  // immediately, this just mirrors that write into `stagedId3v2Frames`.
  const stagedId3v2Frames: Record<string, Uint8Array[]> = {};
  // Mirrors WasiFileHandle.destroyed: destroy() is idempotent, and the flag
  // makes the released state observable for parity tests (taglib-t4sn).
  let destroyed = false;
  const dirtyChannels = new Set<string>();

  // A property write through the merge. `rtng` uses the same path: the native
  // advisory byte is reached through ITUNESADVISORY so C++'s
  // normalize_advisory_write runs (an Int item under `rtng` is not the Byte).
  const writeProperty = (key: string, value: string): void => {
    mergeProperties(raw as unknown as RawPropertyMapHandle, {
      [key]: value === "" ? [] : [value],
    });
  };

  const overrides: Record<string, unknown> = {
    setProperties(update: Record<string, string[]>): void {
      mergeProperties(raw as unknown as RawPropertyMapHandle, update);
    },
    // Through the merge too: Embind's C++ setProperty only adds the key, so an
    // alias spelling of the same field survived beside the new value.
    setProperty(key: string, value: string): void {
      writeProperty(key, value);
    },
    setMP4Item(key: string, value: string): void {
      if (key === "rtng") {
        writeProperty("ITUNESADVISORY", value);
        return;
      }
      assertAtomEdit(raw.setMP4Item(key, value), key);
    },
    removeMP4Item(key: string): void {
      if (key === "rtng") {
        writeProperty("ITUNESADVISORY", "");
        return;
      }
      assertAtomEdit(raw.removeMP4Item(key), key);
    },
    isFieldDirty(field: string): boolean | undefined {
      return TRACKED_CHANNELS.has(field) ? dirtyChannels.has(field) : undefined;
    },
    save(options?: SaveOptions): boolean {
      // No options (or an empty object) keeps the historical save path.
      if (
        options === undefined ||
        (options.id3v2Version === undefined && options.id3v1 === undefined)
      ) {
        return raw.save();
      }
      if (raw.saveWithId3Options === undefined) return raw.save();
      return raw.saveWithId3Options(
        options.id3v2Version === 3 ? 3 : 4,
        options.id3v1 === undefined
          ? ID3V1_SAVE_MODES.write
          : ID3V1_SAVE_MODES[options.id3v1],
      );
    },
    getTagData(): BasicTagData {
      const tw = raw.getTag();
      // The comment is the PropertyMap's COMMENT, as WASI reads it: the bare
      // COMM frame or ID3v1's comment. Tag::comment() falls back to the first
      // DESCRIBED frame, so it reported iTunNORM's hex as the comment, and
      // writing that echo back stored it as a real one.
      const { COMMENT: comment = [] } = (
        raw as unknown as RawPropertyMapHandle
      ).getProperties();
      return {
        title: tw.title(),
        artist: tw.artist(),
        album: tw.album(),
        comment: comment[0] ?? "",
        genre: tw.genre(),
        year: tw.year(),
        track: tw.track(),
      };
    },
    setTagData(data: Partial<BasicTagData>) {
      const tw = raw.getTag();
      if (data.title !== undefined) tw.setTitle(data.title);
      if (data.artist !== undefined) tw.setArtist(data.artist);
      if (data.album !== undefined) tw.setAlbum(data.album);
      // Written in C++ in WASI's order (PropertyMap, mirror, guard): called
      // directly, ID3v2::Tag::setComment deletes every COMM frame on "" and
      // overwrites a described one such as iTunNORM when no bare frame exists.
      if (data.comment !== undefined) {
        (raw as unknown as { writeComment(v: string): void }).writeComment(
          data.comment,
        );
      }
      if (data.genre !== undefined) tw.setGenre(data.genre);
      if (data.year !== undefined) tw.setYear(data.year);
      if (data.track !== undefined) tw.setTrack(data.track);
    },
    getBextData(): Uint8Array | undefined {
      const v = (raw as unknown as { getBextData(): unknown }).getBextData();
      if (v === undefined || v === null) return undefined;
      const u8 =
        v instanceof Uint8Array ? v : new Uint8Array(v as ArrayLike<number>);
      return u8.length > 0 ? u8 : undefined;
    },
    setBextData(data: Uint8Array | null) {
      (
        raw as unknown as { setBextData(d: Uint8Array | null): void }
      ).setBextData(data ?? null);
    },
    getIxml(): string | undefined {
      const v = (raw as unknown as { getIxml(): unknown }).getIxml();
      return typeof v === "string" && v.length > 0 ? v : undefined;
    },
    setIxml(data: string | null) {
      (raw as unknown as { setIxml(d: string | null): void }).setIxml(
        data ?? null,
      );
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
    setLyrics(lyrics: RawLyrics[]) {
      const handle = raw as unknown as {
        getProperties(): Record<string, string[]>;
        setProperties(p: Record<string, string[]>): void;
      };
      const props = handle.getProperties();
      if (lyrics.length > 0) props["LYRICS"] = lyrics.map((l) => l.text);
      else delete props["LYRICS"];
      handle.setProperties(props);
    },
    setId3v2Frames(id: string, data: Uint8Array[]) {
      stagedId3v2Frames[id] = data.map((d) => new Uint8Array(d));
      (
        raw as unknown as {
          setId3v2Frames(id: string, data: Uint8Array[]): void;
        }
      ).setId3v2Frames(id, data);
    },
    removeId3v2Frames(id: string) {
      stagedId3v2Frames[id] = [];
      (
        raw as unknown as { removeId3v2Frames(id: string): void }
      ).removeId3v2Frames(id);
    },
    getStagedId3v2Frames(): Record<string, Uint8Array[]> | undefined {
      return Object.keys(stagedId3v2Frames).length > 0
        ? { ...stagedId3v2Frames }
        : undefined;
    },
    hasId3Tags(): { v1: boolean; v2: boolean } {
      const v = (raw as unknown as { hasId3Tags(): unknown }).hasId3Tags();
      if (!v || typeof v !== "object") return { v1: false, v2: false };
      const o = v as { v1?: unknown; v2?: unknown };
      return { v1: o.v1 === true, v2: o.v2 === true };
    },
    stripId3Tags(opts: { v1: boolean; v2: boolean }) {
      (
        raw as unknown as {
          stripId3Tags(o: { v1: boolean; v2: boolean }): void;
        }
      ).stripId3Tags(opts);
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      (raw as unknown as { destroy(): void }).destroy();
    },
    get destroyed(): boolean {
      return destroyed;
    },
    // taglib-qyw2: the PropertyMap erase pass computes freeform item names
    // from the property table (upper-cased) and misses the restored exact-case
    // atom (taglib-bnhl), so clears queue the exact name here; the imperative
    // Embind model applies removeItem immediately, before setProperties.
    setMp4ItemRemovals(removals: string[]): void {
      const handle = raw as unknown as { removeMP4Item(name: string): void };
      for (const name of removals) handle.removeMP4Item(name);
    },
    getMP4FreeformItems(): RawMP4FreeformItem[] {
      return raw.getMP4FreeformItems();
    },
    setMP4FreeformItems(items: readonly RawMP4FreeformItem[]): void {
      raw.setMP4FreeformItems(items);
    },
    getAudioProperties(): AudioProperties | null {
      const pw = raw.getAudioProperties();
      if (!pw) return null;
      const containerFormat = (pw.containerFormat() ||
        "unknown") as ContainerFormat;
      const codec = (pw.codec() || "unknown") as AudioCodec;
      const codecId = pw.codecId();
      const mpegVersion = pw.mpegVersion();
      const formatVersion = pw.formatVersion();
      const bitrateMode = pw.bitrateMode();
      const mpeg = pw.mpeg();
      // isEncrypted: true is reported only for formats whose properties carry
      // the flag, so pass it through whatever the container; MP4/ASF always
      // report it, defaulting to false. The WASI adapter evaluates the same
      // way (taglib-rcz).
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
        ...(mpegVersion > 0 ? { mpegVersion, mpegLayer: pw.mpegLayer() } : {}),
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
        // enum was mapped (the WASI side never emitted it there) — taglib-kswf.
        ...(containerFormat === "OGG" && codec === "Opus"
          ? { outputGainDb: pw.outputGainDb() }
          : {}),
      };
    },
  };

  // The brand is asserted exactly here: this is the single boundary where a
  // raw Embind handle becomes a library-owned WasmFileHandle (taglib-0te).
  return new Proxy(raw as unknown as FileHandle, {
    get(target, prop, receiver) {
      const resolved: unknown =
        prop in overrides
          ? overrides[prop as string]
          : Reflect.get(target, prop, receiver);
      const callable =
        typeof resolved === "function" && !(prop in overrides)
          ? (resolved as (...args: unknown[]) => unknown).bind(target)
          : resolved;
      const channel =
        typeof prop === "string" && Object.hasOwn(CHANNEL_SETTERS, prop)
          ? CHANNEL_SETTERS[prop]
          : undefined;
      if (channel === undefined || typeof callable !== "function") {
        return callable;
      }
      return (...args: unknown[]) => {
        const result = (callable as (...a: unknown[]) => unknown)(...args);
        dirtyChannels.add(channel);
        return result;
      };
    },
  }) as unknown as WasmFileHandle;
}
