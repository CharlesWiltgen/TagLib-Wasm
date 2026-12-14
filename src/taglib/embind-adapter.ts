/**
 * @fileoverview Adapts Embind-generated FileHandle to the data-oriented interface.
 *
 * Embind objects store methods on the prototype, so `{ ...raw }` won't copy them.
 * A Proxy forwards all property access to the raw Embind object by default,
 * overriding only getTagData, setTagData, and getAudioProperties.
 */

import type {
  FileHandle,
  RawChapter,
  RawLyrics,
  WasmFileHandle,
} from "../wasm.ts";
import type { BasicTagData, RawMP4FreeformItem } from "../types/tags.ts";
import { ID3V1_SAVE_MODES, type SaveOptions } from "../types/save-options.ts";
import { fromTagLibKey, toTagLibKey } from "../constants/properties.ts";
import { BASIC_WIRE_KEYS, basicTagStrings } from "../utils/basic-tag.ts";
import {
  canonicalField,
  clearedPropertyFields,
  propertyWriteDrops,
  withAtomEdit,
  type AtomEditLog,
  type PropertyWriteKind,
} from "./mp4-atom-edits.ts";
import {
  basicTagWriteEntries,
  foldedPairWrites,
  groupByAtom,
  RATING_ATOM,
  sameGroup,
} from "./mp4-atom-writes.ts";
import { MP4_ITEM_NAMES_KEY } from "./mp4-item-names.ts";
import {
  planPropertyWrite,
  type PlannedPropertyWrite,
} from "./mp4-property-plan.ts";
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
  /** Load the concatenated head+tail image of a partial load. */
  loadPartial(buffer: Uint8Array): boolean;
  /** Apply the differences from `from` to this handle directly to `target`. */
  transferChanges(from: EmbindFileHandle, target: EmbindFileHandle): boolean;
  save(): boolean;
  saveWithId3Options?(version: number, mode: number): boolean;
  getTag(): EmbindTagWrapper;
  getAudioProperties(): EmbindAudioPropertiesWrapper | null;
  getMP4Item(key: string): string;
  /** False when the atom has no string item form; the wrapper throws. */
  setMP4Item(key: string, value: string): boolean;
  removeMP4Item(key: string): boolean;
  /** One exact-atom edit; false when C++ cannot represent it as a string item. */
  applyMP4AtomEdit(
    key: string,
    type: number,
    values: readonly Uint8Array[],
  ): boolean;
  /** Apply only the named MP4 property fields (the written-fields delta). */
  applyMP4PropertyFields(properties: Record<string, string[]>): boolean;
  getMP4FreeformItems(): RawMP4FreeformItem[];
  isMP4(): boolean;
  setChapters(chapters: RawChapter[], mp4ChapterStyle: string): void;
  [key: string]: unknown;
}

/** Embind's raw PropertyMap accessors, which replace the whole map. */
type RawPropertyMapHandle = {
  getProperties(): Record<string, string[]>;
  setProperties(properties: Record<string, string[]>): void;
  isMP4(): boolean;
};

/** The field a property key names, whatever its spelling (ALBUM ARTIST -> ALBUMARTIST). */
const fieldOf = (key: string): string => toTagLibKey(fromTagLibKey(key));

/** The raw numerator each total field pairs with in the int-pair fold. */
const PAIR_RAW_KEY: Readonly<Record<string, string>> = {
  TRACKTOTAL: "TRACKNUMBER",
  DISCTOTAL: "DISCNUMBER",
};

/**
 * The BasicTagData field a canonical property key names, when it has one.
 * `year`/`track` canonicalize to DATE/TRACKNUMBER, so a property write of those
 * keys is the later operation over an earlier typed setter.
 */
const BASIC_FIELD_OF_PROPERTY: Readonly<Record<string, keyof BasicTagData>> = {
  title: "title",
  artist: "artist",
  album: "album",
  comment: "comment",
  genre: "genre",
  date: "year",
  trackNumber: "track",
};

/**
 * Send one non-MP4 property write as a DELTA: the named keys change, every
 * other spelling of an updated field is removed, and untouched fields never
 * ride the message. MP4 property writes do not come through here — they use
 * the written-fields delta primitive (`applyMP4PropertyFields`), which never
 * rewrites an untouched atom (taglib-6ubi.22).
 *
 * Re-sending the read projection is what let an unrelated COMPOSER write
 * overwrite ID3v1's and APEv2's artist: the C++ apply now merges the delta
 * into each field's physical owner (`taglib_live_property_delta.h`), so an
 * omitted key must stay omitted. An update key still removes EVERY other
 * spelling of its field first (decision taglib-ry0r), so a canonical update
 * replaces an aliased field and a raw-spelled one from a rebuild still
 * matches. Removal runs before any write, so an update carrying two spellings
 * keeps both.
 */
function mergeProperties(
  raw: RawPropertyMapHandle,
  update: Record<string, string[]>,
): void {
  const delta: Record<string, string[]> = { ...update };
  const updatedFields = new Set(Object.keys(update).map(fieldOf));
  // The keys this message already writes, as they reach the C++ map. A
  // projection spelling that encodes to one of them IS that entry, so
  // emitting a second [] entry would collide and win. (toTagLibKey maps the
  // canonical camel spellings only; an on-disk alias like "ALBUM ARTIST"
  // stays distinct and must be removed explicitly.)
  const writtenKeys = new Set(
    Object.keys(update).map((key) => toTagLibKey(key)),
  );
  for (const key of Object.keys(raw.getProperties())) {
    if (!updatedFields.has(fieldOf(key))) continue;
    if (writtenKeys.has(toTagLibKey(key))) continue;
    delta[key] = [];
  }
  raw.setProperties(delta);
}

/**
 * The Proxy is the public face; the native diff needs the raw object behind
 * the OTHER handle, which Embind cannot unwrap from a Proxy itself. Module
 * scoped because two handles are always two wrap calls.
 */
const rawOf = new WeakMap<object, EmbindFileHandle>();

/** @internal Wrap an Embind FileHandle with a Proxy for the data-oriented interface. */
export function wrapEmbindHandle(raw: EmbindFileHandle): WasmFileHandle {
  // Mirrors WasiFileHandle.destroyed: destroy() is idempotent, and the flag
  // makes the released state observable for parity tests (taglib-t4sn).
  let destroyed = false;

  // The live write planner's exact-atom log. Embind applies every write
  // immediately; the log is what decides which pending edits a later write
  // supersedes, so it is live state, not a reconstruct record.
  let atomEdits: AtomEditLog = new Map();
  const encoder = new TextEncoder();

  /** Atom types from the live freeform list plus pending exact writes. */
  const atomTypes = (): Map<string, number> => {
    const types = new Map<string, number>();
    for (const item of raw.getMP4FreeformItems()) {
      types.set(`----:${item.mean}:${item.name}`, item.type);
    }
    for (const [key, edit] of atomEdits) {
      // A removal records the type the atom had when it was removed; the live
      // list no longer has it, so its own entry is the only type source.
      if (edit.values.length > 0 || !types.has(key)) types.set(key, edit.type);
    }
    return types;
  };

  /**
   * Record one property-surface write: plan the exact-atom delta, drop the
   * pending edits it supersedes (the live write will apply immediately), and
   * keep the written value even when equal to the read. A rebuild replays the
   * written values and the log, so both backends share one model.
   */
  const planNonMp4Write = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): {
    folded: ReadonlyMap<string, readonly string[] | null>;
    nextLog: AtomEditLog;
  } => {
    let nextLog = atomEdits;
    if (atomEdits.size > 0) {
      const fields = Object.keys(entries);
      const drops = propertyWriteDrops(
        atomEdits,
        { kind, fields },
        atomTypes(),
        entries,
      );
      if (drops.replaced.size > 0) {
        const next = new Map(atomEdits);
        for (const atom of drops.replaced) next.delete(atom);
        nextLog = next;
      }
    }
    // A total write drops the pending pair edit; keep the folded raw pair so
    // a rebuild does not replay the total against the file's original pair.
    const folded = foldedPairWrites(atomEdits, nextLog, entries);
    return { folded, nextLog };
  };

  const recordWrite = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): PlannedPropertyWrite | undefined => {
    let folded: ReadonlyMap<string, readonly string[] | null>;
    let plan: PlannedPropertyWrite | undefined;
    if (raw.isMP4()) {
      // Written fields are the authority and the freeform effects ride the
      // exact-atom log (taglib-6ubi.22) — the same planner WASI uses.
      plan = planPropertyWrite(
        { _mp4Freeform: raw.getMP4FreeformItems() },
        atomEdits,
        { kind, entries },
      );
      atomEdits = plan.log;
      folded = plan.folded;
    } else {
      const planned = planNonMp4Write(entries, kind);
      folded = planned.folded;
      atomEdits = planned.nextLog;
    }
    void folded;
    void clearedPropertyFields(kind, Object.keys(entries), entries);
    return plan;
  };

  /**
   * Apply one MP4 property delta: the written fields through the per-field
   * primitive, then the exact atom edits last. Nothing else is written.
   */
  const applyMp4Write = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): void => {
    const plan = recordWrite(entries, kind);
    const fields: Record<string, string[]> = {};
    for (const [key, values] of Object.entries(entries)) {
      if (key === MP4_ITEM_NAMES_KEY) continue;
      // Typed setters and aliases name fields ("track", "year"); the C++
      // primitive takes TagLib wire keys ("TRACKNUMBER", "DATE").
      fields[toTagLibKey(fromTagLibKey(key))] =
        values === undefined ? [] : [...values];
    }
    const names = new Set<string>([
      ...(entries[MP4_ITEM_NAMES_KEY] ?? []),
      ...(plan?.effects.names ?? []),
    ]);
    if (names.size > 0) fields[MP4_ITEM_NAMES_KEY] = [...names];
    raw.applyMP4PropertyFields(fields);
    for (const edit of plan?.effects.edits.values() ?? []) {
      assertAtomEdit(
        raw.applyMP4AtomEdit(edit.key, edit.type, edit.values),
        edit.key,
      );
    }
  };

  // A property write on a non-MP4 format is a delta (see mergeProperties).
  // MP4 uses the written-fields delta.
  const writeProperty = (key: string, value: string): void => {
    const wireKey = toTagLibKey(fromTagLibKey(key));
    const update: Record<string, string[]> = {
      [wireKey]: value === "" ? [] : [value],
    };
    // A total-only write must carry the numerator it pairs with: without it
    // the int-pair fold has nothing to keep and writes "0/total".
    const rawKey = PAIR_RAW_KEY[wireKey];
    if (rawKey !== undefined && value !== "") {
      const current = (raw as unknown as RawPropertyMapHandle).getProperties();
      const numerator = (current[rawKey]?.[0] ?? "").split("/")[0];
      if (numerator !== "") update[rawKey] = [numerator];
    }
    if (raw.isMP4()) {
      applyMp4Write(update, "propertyMap");
      return;
    }
    recordWrite(update, "propertyMap");
    // A typed single-value write, never a replace-style PropertyMap write: the
    // merged union projection would copy the primary tag's values into every
    // secondary tag (APEv2/ID3v1) on an unrelated edit. DATE/TRACKNUMBER keep
    // the merged-map path so their raw string survives, and COMMENT keeps the
    // described-COMM guard the C++ writeComment implements.
    const camel = fromTagLibKey(wireKey);
    if (
      camel === "title" ||
      camel === "artist" ||
      camel === "album" ||
      camel === "genre"
    ) {
      const tw = raw.getTag();
      try {
        if (camel === "title") tw.setTitle(value);
        else if (camel === "artist") tw.setArtist(value);
        else if (camel === "album") tw.setAlbum(value);
        else tw.setGenre(value);
      } finally {
        tw.delete();
      }
      return;
    }
    if (wireKey === "COMMENT") {
      (raw as unknown as { writeComment(v: string): void }).writeComment(value);
      return;
    }
    mergeProperties(raw as unknown as RawPropertyMapHandle, update);
  };

  const overrides: Record<string, unknown> = {
    loadPartial(buffer: Uint8Array): boolean {
      return raw.loadPartial(buffer);
    },
    transferChanges(from: FileHandle, target: FileHandle): boolean {
      const peeledFrom = rawOf.get(from);
      const peeledTarget = rawOf.get(target);
      if (peeledFrom === undefined || peeledTarget === undefined) {
        throw new MetadataError(
          "read",
          "Cannot transfer changes between handles from different backends",
        );
      }
      return raw.transferChanges(peeledFrom, peeledTarget);
    },
    setProperties(update: Record<string, string[]>): void {
      if (raw.isMP4()) {
        applyMp4Write(update, "propertyMap");
        return;
      }
      recordWrite(update, "propertyMap");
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
      atomEdits = withAtomEdit(atomEdits, {
        key,
        type: 1,
        values: value === "" ? [] : [encoder.encode(value)],
      });
    },
    removeMP4Item(key: string): void {
      if (key === "rtng") {
        writeProperty("ITUNESADVISORY", "");
        return;
      }
      // Read the atom before the removal: a later property write asks
      // atomTypes() whether the removal was a typed atom, and the live list no
      // longer carries it (Issue 2: a removed twin resurrected after a title
      // write).
      const removed = raw
        .getMP4FreeformItems()
        .find((item) => `----:${item.mean}:${item.name}` === key);
      assertAtomEdit(raw.removeMP4Item(key), key);
      atomEdits = withAtomEdit(atomEdits, {
        key,
        type: removed?.type ?? atomEdits.get(key)?.type ?? 1,
        values: [],
      });
    },
    setMP4FreeformItems(items: readonly RawMP4FreeformItem[]): void {
      // Diff the live list into exact atom edits (taglib-6ubi.22): a
      // full-list write is a DIFF, never a replace-all. Atoms the reader
      // cannot represent (an empty mean/name) are absent from `previous`, so
      // they are never named here and the save cannot delete them.
      const previous = groupByAtom(raw.getMP4FreeformItems());
      const next = groupByAtom(items);
      let log = atomEdits;
      for (const atom of new Set([...previous.keys(), ...next.keys()])) {
        const was = previous.get(atom) ?? [];
        const now = next.get(atom) ?? [];
        if (sameGroup(was, now)) continue;
        const type = now[0]?.type ?? was[0]?.type ?? 1;
        const values = now.map((item) => new Uint8Array(item.value));
        log = withAtomEdit(log, { key: atom, type, values });
        assertAtomEdit(raw.applyMP4AtomEdit(atom, type, values), atom);
      }
      atomEdits = log;
    },
    save(options?: SaveOptions): boolean {
      // No options (or an empty object) keeps the historical save path.
      let ok: boolean;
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
      // A successful save settles the pending planner log; a failed one keeps
      // it so a retry can replay the same edits.
      if (ok) atomEdits = new Map();
      return ok;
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
    setTagData(data: Partial<BasicTagData>) {
      // The write is recorded as written fields (a rebuild replays it) and, on
      // MP4, applied through the same per-field primitive as setProperties.
      // It is never a full-map rewrite (taglib-6ubi.22).
      const { entries } = basicTagWriteEntries(data);
      const keys = Object.keys(entries);
      const kind: PropertyWriteKind =
        keys.length === 1 && keys[0] === "comment" ? "comment" : "typedSetter";
      if (raw.isMP4()) {
        applyMp4Write(entries, kind);
        return;
      }
      recordWrite(entries, kind);

      const tw = raw.getTag();
      try {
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
      } finally {
        tw.delete();
      }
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
      // MP4's LYRICS/©lyr channel treats an empty text as no lyric (the WASI
      // MP4 path filters it); other formats keep the entries verbatim, as they
      // always did (see tests/audio-file-save.test.ts).
      const mp4 = raw.isMP4();
      const texts = lyrics
        .map((lyric) => lyric.text)
        .filter((text) => !mp4 || text !== "");
      if (mp4) {
        applyMp4Write({ LYRICS: texts }, "propertyMap");
        return;
      }
      recordWrite({ LYRICS: texts }, "propertyMap");
      // LYRICS only: the C++ write is a DELTA where an omitted key means
      // "unchanged". Re-sending the projection made a clear a no-op and
      // pushed every basic field through the owners of an unrelated edit.
      (raw as unknown as RawPropertyMapHandle).setProperties({ LYRICS: texts });
    },
    // The ratings channel is authoritative over a pending RATING item edit,
    // exactly as WASI's setRatings makes it (the write mirrors the atom).
    setRatings(
      ratings: { rating: number; email?: string; counter?: number }[],
    ) {
      if (atomEdits.has(RATING_ATOM)) {
        const next = new Map(atomEdits);
        next.delete(RATING_ATOM);
        atomEdits = next;
      }
      // The raw Embind class declares setRatings on its C++ prototype only.
      const ratingsHandle = raw as unknown as {
        setRatings(v: typeof ratings): void;
      };
      ratingsHandle.setRatings(ratings);
    },
    setId3v2Frames(id: string, data: Uint8Array[]) {
      (
        raw as unknown as {
          setId3v2Frames(id: string, data: Uint8Array[]): void;
        }
      ).setId3v2Frames(id, data);
    },
    removeId3v2Frames(id: string) {
      (
        raw as unknown as { removeId3v2Frames(id: string): void }
      ).removeId3v2Frames(id);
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
    setChapters(chapters: RawChapter[], mp4ChapterStyle: string) {
      raw.setChapters(chapters, mp4ChapterStyle);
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
  rawOf.set(proxy, raw);
  return proxy;
}
