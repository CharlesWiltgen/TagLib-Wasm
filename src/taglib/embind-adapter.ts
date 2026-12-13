/**
 * @fileoverview Adapts Embind-generated FileHandle to the data-oriented interface.
 *
 * Embind objects store methods on the prototype, so `{ ...raw }` won't copy them.
 * A Proxy forwards all property access to the raw Embind object by default,
 * overriding only getTagData, setTagData, and getAudioProperties.
 */

import type { FileHandle, RawLyrics, WasmFileHandle } from "../wasm.ts";
import type { BasicTagData, RawMP4FreeformItem } from "../types/tags.ts";
import type {
  EditedFieldValues,
  MP4AtomEditWire,
} from "../types/mp4-atom-edits.ts";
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
import { isControlKey } from "../utils/control-keys.ts";
import {
  ambiguousPairError,
  applyNumericPairOperation,
  isNumericPairField,
  storesCombinedPair,
} from "../utils/numeric-pair-intent.ts";
import { deferredDiinWrites, recordDiinIntent } from "../utils/diin-intent.ts";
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
  getFormat(): string;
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
  getProperties(): Record<string, string[]>;
  /**
   * Native write-intent delta: the caller's changed keys only, with an empty
   * list as the explicit clear. Never a reconstructed map.
   */
  setDelta(delta: Record<string, string[]>): EmbindDeltaOutcome;
  [key: string]: unknown;
}

/** @internal Outcome of one native delta application. */
export interface EmbindDeltaOutcome {
  ok: boolean;
  code: string;
  tag: string;
  key: string;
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
  // The pending FLAC ID3-strip request. Embind applies the strip immediately;
  // this record lets a partial-load reconstruct replay it on the fresh handle
  // (write-intent Task 9).
  let stagedId3Strip: { v1: boolean; v2: boolean } | undefined;
  // Mirrors WasiFileHandle.destroyed: destroy() is idempotent, and the flag
  // makes the released state observable for parity tests (taglib-t4sn).
  let destroyed = false;
  const dirtyChannels = new Set<string>();

  // ADR-010 decision 10 (Task 4): the pending exact-atom log and the WRITTEN
  // property values a rebuild copies. Embind applies every write immediately;
  // this state is only the reconstruct's record (the fresh target replays it),
  // and a successful save settles it exactly as the WASI handle does.
  let atomEdits: AtomEditLog = new Map();
  const writtenFields = new Map<string, readonly string[] | null>();
  // DIIN's last representable title/artist write (null = clear), replayed by a
  // reconstruct before the final written value. See src/utils/diin-intent.ts.
  const diinIntent = new Map<string, readonly string[] | null>();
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
  ): {
    plan: PlannedPropertyWrite | undefined;
    pairDelta: Map<string, readonly string[] | null>;
  } => {
    const cleared = clearedPropertyFields(kind, Object.keys(entries), entries);
    // `_`+lowercase keys are write-time directives (`_mp4ItemNames`), not
    // fields; `_FOO` is legitimate metadata. The rebuild recomputes the
    // directives from the changed keys.
    const canonical = new Map<string, readonly string[] | undefined>();
    for (const [key, values] of Object.entries(entries)) {
      if (isControlKey(key)) continue;
      canonical.set(canonicalField(key), values);
    }
    // Non-MP4 number/total pairs go through the SAME ordered reducer as WASI,
    // so a reconstruction replays the operation's whole pair decision rather
    // than the last key encountered. MP4's pair rides its exact-atom log.
    // Resolve it BEFORE any state changes: an ambiguous edit must leave the
    // tags and the written record exactly as they were.
    const format = raw.isMP4() ? "MP4" : raw.getFormat();
    const fold = raw.isMP4()
      ? undefined
      : applyNumericPairOperation(writtenFields, canonical, cleared, {
          read: (field) => raw.getProperties()[toTagLibKey(field)] ?? [],
          isRawPending: (frameId) => stagedId3v2Frames[frameId] !== undefined,
          foldsTotal: storesCombinedPair(format),
        });
    if (fold?.ambiguous !== undefined) {
      throw ambiguousPairError(fold.ambiguous);
    }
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
    const pairDelta =
      fold?.delta ?? new Map<string, readonly string[] | null>();
    const nextWritten = new Map(fold?.written ?? writtenFields);
    for (const [field, values] of canonical) {
      if (isNumericPairField(field) && !raw.isMP4()) continue;
      const empty = cleared.has(field) || values === undefined;
      nextWritten.set(field, empty ? null : [...values]);
    }
    for (const [field, values] of folded) nextWritten.set(field, values);
    writtenFields.clear();
    for (const [field, values] of nextWritten) writtenFields.set(field, values);
    if (format === "DSDIFF") recordDiinIntent(diinIntent, entries);
    return { plan, pairDelta };
  };

  /**
   * Apply one MP4 property delta: the written fields through the per-field
   * primitive, then the exact atom edits last. Nothing else is written.
   */
  const applyMp4Write = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): void => {
    const { plan } = recordWrite(entries, kind);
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

  /**
   * Send the caller's changed keys to the native dispatcher as a delta.
   *
   * Only these entries cross the boundary — never the remaining property map —
   * so the native side applies exactly what the caller wrote: an empty list
   * clears, `[""]` stays a literal value, a multi-value list stays multi, and
   * untouched fields are not rewritten anywhere (write-intent Task 7).
   */
  const applyDelta = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    pairDelta: ReadonlyMap<string, readonly string[] | null> = new Map(),
  ): void => {
    // Build the COMPLETE logical operation first: the caller's entries plus
    // the pair components the whole operation resolves to. Aliases expand only
    // afterwards, so a computed sibling clear reaches every spelling the file
    // holds (a FLAC TOTALTRACKS used to survive beside the canonical clear).
    const logical = new Map<string, string[]>();
    for (const [key, values] of Object.entries(entries)) {
      // `_`+lowercase keys are write-time directives, not properties; `_FOO`
      // is legitimate user metadata.
      if (isControlKey(key) || values === undefined) continue;
      logical.set(toTagLibKey(fromTagLibKey(key)), [...values]);
    }
    for (const [field, values] of pairDelta) {
      logical.set(toTagLibKey(field), values === null ? [] : [...values]);
    }
    // Editing a field replaces EVERY spelling of it (decision taglib-ry0r):
    // Embind reads the file's own spelling ("ALBUM ARTIST", "ORGANIZATION"),
    // while writes arrive canonical (ALBUMARTIST, LABEL). Only the edited
    // fields' spellings are added; untouched fields are never sent.
    const spellings = new Map<string, string[]>();
    for (const key of Object.keys(raw.getProperties())) {
      const field = toTagLibKey(fromTagLibKey(key));
      const keys = spellings.get(field);
      if (keys === undefined) spellings.set(field, [key]);
      else keys.push(key);
    }
    const delta: Record<string, string[]> = {};
    for (const [canonical, values] of logical) {
      delta[canonical] = values;
      for (const existing of spellings.get(canonical) ?? []) {
        if (existing !== canonical && !logical.has(existing)) {
          delta[existing] = [];
        }
      }
    }
    if (Object.keys(delta).length === 0) return;
    const outcome = raw.setDelta(delta);
    if (!outcome.ok) {
      throw new MetadataError(
        "write",
        `Cannot apply ${outcome.tag} property "${outcome.key}": ${outcome.code}`,
      );
    }
  };

  /**
   * Apply a non-MP4 property delta and commit its written-value record ONLY
   * after the native dispatcher accepts it. Embind applies immediately, so a
   * rejected plan (binary collision, unrepresentable key) must leave both the
   * tags and the rebuild record exactly as they were (review #5).
   */
  const applyNonMp4Write = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): void => {
    const previousEdits = atomEdits;
    const previousWritten = new Map(writtenFields);
    try {
      const { pairDelta } = recordWrite(entries, kind);
      applyDelta(entries, pairDelta);
    } catch (error) {
      atomEdits = previousEdits;
      writtenFields.clear();
      for (const [field, values] of previousWritten) {
        writtenFields.set(field, values);
      }
      throw error;
    }
  };

  // A property write on a non-MP4 format is a delta: only the written keys
  // reach the tags that own them. MP4 uses its written-fields delta.
  const writeProperty = (key: string, value: string): void => {
    const update = { [key]: value === "" ? [] : [value] };
    if (raw.isMP4()) {
      applyMp4Write(update, "propertyMap");
      return;
    }
    applyNonMp4Write(update, "propertyMap");
  };

  const overrides: Record<string, unknown> = {
    setProperties(update: Record<string, string[]>): void {
      if (raw.isMP4()) {
        applyMp4Write(update, "propertyMap");
        return;
      }
      applyNonMp4Write(update, "propertyMap");
    },
    // Through the delta too: Embind's C++ setProperty only added the key, so an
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
    isFieldDirty(field: string): boolean | undefined {
      return TRACKED_CHANNELS.has(field) ? dirtyChannels.has(field) : undefined;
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
      // ADR-010 decision 9: a successful save settles the pending state; a
      // failed one keeps it so a retry can replay the same edits.
      if (ok) {
        atomEdits = new Map();
        writtenFields.clear();
        diinIntent.clear();
        stagedId3Strip = undefined;
      }
      return ok;
    },
    getTagData(): BasicTagData {
      const tw = raw.getTag();
      // Every scalar field is the property map's first value, as WASI reads
      // it: the scalar view must not depend on which backend is in use
      // (taglib-6ubi.14). Tag accessors join multi-values ("T1 / T2") and
      // Tag::comment() falls back to the first DESCRIBED frame, so an echoed
      // read could collapse a field or store iTunNORM's hex as the comment.
      const properties = raw.getProperties();
      return {
        ...basicTagStrings((field) => properties[BASIC_WIRE_KEYS[field]]),
        year: tw.year(),
        track: tw.track(),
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
      // Typed setters are one-entry deltas like every other write; the native
      // dispatcher reaches every tag that owns the field (APEv2/ID3v1 too).
      applyNonMp4Write(entries, kind);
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
      // LYRICS is a nonbasic key: the delta lands on the file's primary tag
      // (ID3v2 USLT / Xiph LYRICS) and leaves the basic fields untouched.
      applyNonMp4Write({ LYRICS: texts }, "propertyMap");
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
      stagedId3Strip = {
        v1: (stagedId3Strip?.v1 ?? false) || opts.v1,
        v2: (stagedId3Strip?.v2 ?? false) || opts.v2,
      };
    },
    getStagedId3Strip(): { v1: boolean; v2: boolean } | undefined {
      return stagedId3Strip === undefined ? undefined : { ...stagedId3Strip };
    },
    setStagedId3Strip(opts: { v1: boolean; v2: boolean }): void {
      (
        raw as unknown as {
          stripId3Tags(o: { v1: boolean; v2: boolean }): void;
        }
      ).stripId3Tags(opts);
      stagedId3Strip = {
        v1: (stagedId3Strip?.v1 ?? false) || opts.v1,
        v2: (stagedId3Strip?.v2 ?? false) || opts.v2,
      };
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
    getMp4AtomEdits(): MP4AtomEditWire[] {
      return [...atomEdits.values()].map((edit): MP4AtomEditWire => [
        edit.key,
        edit.type,
        edit.values.map((value) => new Uint8Array(value)),
      ]);
    },
    // The target of a rebuild replays the copied log LAST; Embind has no
    // save-time log, so each edit is applied through the C++ primitive now.
    setMp4AtomEdits(edits: readonly MP4AtomEditWire[]): void {
      let log: AtomEditLog = new Map();
      for (const [key, type, values] of edits) {
        log = withAtomEdit(log, {
          key,
          type,
          values: values.map((value) => new Uint8Array(value)),
        });
      }
      atomEdits = log;
      for (const edit of log.values()) {
        if (!raw.applyMP4AtomEdit(edit.key, edit.type, [...edit.values])) {
          throw new MetadataError(
            "write",
            `MP4 atom "${edit.key}" cannot be replayed`,
          );
        }
      }
    },
    getEditedFields(): EditedFieldValues {
      return Object.fromEntries(
        [...writtenFields].map(([field, values]) => [
          field,
          values === null ? null : [...values],
        ]),
      );
    },
    getDeferredTagWrites(): { key: string; values: string[] }[] | undefined {
      const deferred = deferredDiinWrites(diinIntent, writtenFields);
      return deferred.length > 0 ? deferred : undefined;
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
