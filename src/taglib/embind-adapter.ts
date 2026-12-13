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
  applyPairOverlay,
  createPairIntentState,
  isPairComponentKey,
  pairIntentFromWire,
  pairIntentHasContent,
  pairIntentWire,
  pairUpdateFromEntries,
  pairValidationKind,
  stagePairOperation,
  type PairFamily,
  type PairIntentState,
  type PairIntentTransfer,
  type PairValidationKind,
  type PairWireEntry,
  type PairWriteUpdate,
} from "../utils/pair-intent.ts";
import {
  applyExactMp4Pair,
  createMp4Baseline,
  loadMp4PairTransfer,
  mp4PairTransfer,
  PAIR_ATOMS,
  stageMp4PairOperation,
  withMp4PairChanges,
  type Mp4Baseline,
} from "./mp4-pair-intent.ts";
import { renderItemValue } from "./mp4-item-render.ts";
import { parseLeadingInt } from "../utils/mirror-fields.ts";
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
  /** Complete staged numeric pair intent, sent immediately before save. */
  setPairIntent?(entries: readonly PairWireEntry[]): EmbindDeltaOutcome;
  hasMP4Item?(key: string): boolean;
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
  let pairIntent: PairIntentState = createPairIntentState();
  const mp4Baseline: Mp4Baseline = createMp4Baseline();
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

  /** Non-pair entries and the pair update of one public operation. */
  const splitPairEntries = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
  ): {
    rest: Record<string, readonly string[]>;
    update: PairWriteUpdate;
  } => {
    const rest: Record<string, readonly string[]> = {};
    for (const [key, values] of Object.entries(entries)) {
      if (values === undefined || isPairComponentKey(key)) continue;
      rest[key] = values;
    }
    return { rest, update: pairUpdateFromEntries(entries) };
  };

  /** Record the written values of the NON-pair fields (pair state carries itself). */
  const recordNonPair = (
    entries: Readonly<Record<string, readonly string[]>>,
    kind: PropertyWriteKind,
  ): void => {
    const cleared = clearedPropertyFields(kind, Object.keys(entries), entries);
    for (const [key, values] of Object.entries(entries)) {
      if (isControlKey(key)) continue;
      const field = canonicalField(key);
      if (isPairComponentKey(field)) continue;
      const empty = cleared.has(field) || values === undefined;
      writtenFields.set(field, empty ? null : [...values]);
    }
  };

  const pairKind = (): PairValidationKind =>
    pairValidationKind(raw.getFormat());

  /** Stage a pair-only operation. Embind applies it at save, not here. */
  const stagePairWrite = (update: PairWriteUpdate): void => {
    if (raw.isMP4()) {
      const staged = stageMp4PairOperation(
        pairIntent,
        mp4Baseline,
        update,
        (atom) => raw.getMP4Item(atom),
      );
      pairIntent = staged.intent;
      atomEdits = withMp4PairChanges(atomEdits, staged.changes);
      for (const change of staged.changes) {
        assertAtomEdit(
          raw.applyMP4AtomEdit(
            change.atom,
            1,
            change.value === null ? [] : [encoder.encode(change.value)],
          ),
          change.atom,
        );
      }
      return;
    }
    pairIntent = stagePairOperation(pairIntent, update, pairKind());
  };

  /**
   * Apply one MP4 property delta: the written fields through the per-field
   * primitive, the exact atom edits last, and finally the resolved pair atom.
   */
  const applyMp4Write = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): void => {
    const { rest, update } = splitPairEntries(entries);
    let plan: PlannedPropertyWrite | undefined;
    if (Object.keys(rest).length > 0) {
      plan = planPropertyWrite(
        { _mp4Freeform: raw.getMP4FreeformItems() },
        atomEdits,
        { kind, entries: rest },
      );
      const fields: Record<string, string[]> = {};
      for (const [key, values] of Object.entries(rest)) {
        if (key === MP4_ITEM_NAMES_KEY) continue;
        fields[toTagLibKey(fromTagLibKey(key))] =
          values === undefined ? [] : [...values];
      }
      const names = new Set<string>([
        ...(entries[MP4_ITEM_NAMES_KEY] ?? []),
        ...(plan.effects.names ?? []),
      ]);
      if (names.size > 0) fields[MP4_ITEM_NAMES_KEY] = [...names];
      raw.applyMP4PropertyFields(fields);
      for (const edit of plan.effects.edits.values()) {
        assertAtomEdit(
          raw.applyMP4AtomEdit(edit.key, edit.type, edit.values),
          edit.key,
        );
      }
      recordNonPair(rest, kind);
    }
    const staged = stageMp4PairOperation(
      pairIntent,
      mp4Baseline,
      update,
      (atom) => raw.getMP4Item(atom),
    );
    pairIntent = staged.intent;
    atomEdits = withMp4PairChanges(plan?.log ?? atomEdits, staged.changes);
    for (const change of staged.changes) {
      assertAtomEdit(
        raw.applyMP4AtomEdit(
          change.atom,
          1,
          change.value === null ? [] : [encoder.encode(change.value)],
        ),
        change.atom,
      );
    }
  };

  /**
   * Send the caller's NON-pair changed keys to the native dispatcher.
   *
   * Only these entries cross the boundary — never the remaining property map —
   * so the native side applies exactly what the caller wrote. Alias spellings
   * of the edited fields are cleared too (decision taglib-ry0r).
   */
  const applyDelta = (
    entries: Readonly<Record<string, readonly string[]>>,
  ): void => {
    const logical = new Map<string, string[]>();
    for (const [key, values] of Object.entries(entries)) {
      if (isControlKey(key)) continue;
      logical.set(toTagLibKey(fromTagLibKey(key)), [...values]);
    }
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
   * Apply a non-MP4 operation: intrinsic pair validation first, then the
   * non-pair delta, and only a clean apply commits the pair slots.
   */
  const applyNonMp4Write = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): void => {
    const { rest, update } = splitPairEntries(entries);
    const candidate = stagePairOperation(pairIntent, update, pairKind());
    const previousWritten = new Map(writtenFields);
    try {
      applyDelta(rest);
    } catch (error) {
      writtenFields.clear();
      for (const [field, values] of previousWritten) {
        writtenFields.set(field, values);
      }
      throw error;
    }
    recordNonPair(rest, kind);
    if (raw.getFormat() === "DSDIFF") recordDiinIntent(diinIntent, rest);
    pairIntent = candidate;
  };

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
      if (key === "trkn" || key === "disk") {
        const exact = applyExactMp4Pair(
          pairIntent,
          mp4Baseline,
          atomEdits,
          key === "trkn" ? "track" : "disc",
          value === "" ? null : value,
        );
        pairIntent = exact.pairIntent;
        atomEdits = exact.log;
        assertAtomEdit(raw.setMP4Item(key, value), key);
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
      if (key === "trkn" || key === "disk") {
        const exact = applyExactMp4Pair(
          pairIntent,
          mp4Baseline,
          atomEdits,
          key === "trkn" ? "track" : "disc",
          null,
        );
        pairIntent = exact.pairIntent;
        atomEdits = exact.log;
        assertAtomEdit(raw.removeMP4Item(key), key);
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
      // The pair intent is sent immediately before the save (plan §B1): the
      // native planner resolves it against each owner's own representations.
      // MP4 already resolved its atom edits in TS.
      if (!raw.isMP4() && pairIntentHasContent(pairIntent)) {
        if (raw.setPairIntent === undefined) {
          throw new MetadataError(
            "write",
            "This binary cannot apply numeric pair intent: rebuild taglib-web.wasm",
          );
        }
        const outcome = raw.setPairIntent(pairIntentWire(pairIntent));
        if (!outcome.ok) {
          throw new MetadataError(
            "write",
            `Cannot apply ${outcome.tag} pair "${outcome.key}": ${outcome.code}`,
            undefined,
            { code: outcome.code },
          );
        }
      }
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
        pairIntent = createPairIntentState();
        mp4Baseline.clear();
      }
      return ok;
    },
    getProperties(): Record<string, string[]> {
      return applyPairOverlay(raw.getProperties(), pairIntent, true);
    },
    getMP4Item(key: string): string {
      if (key === "trkn" || key === "disk") {
        const edit = atomEdits.get(key);
        if (edit !== undefined) {
          return edit.values.length === 0 ? "" : renderItemValue(key, edit);
        }
      }
      return raw.getMP4Item(key);
    },
    hasMP4Item(key: string): boolean {
      if (key === "trkn" || key === "disk") {
        const edit = atomEdits.get(key);
        if (edit !== undefined) return edit.values.length > 0;
      }
      return raw.hasMP4Item ? raw.hasMP4Item(key) : raw.getMP4Item(key) !== "";
    },
    getPairIntent(): PairIntentTransfer {
      return raw.isMP4()
        ? mp4PairTransfer(pairIntent, mp4Baseline)
        : { entries: pairIntentWire(pairIntent) };
    },
    setPairIntent(transfer: PairIntentTransfer): void {
      if (raw.isMP4()) {
        pairIntent = loadMp4PairTransfer(mp4Baseline, transfer);
      } else {
        pairIntent = pairIntentFromWire(transfer.entries);
      }
    },
    stagePairWrite,
    getTagData(): BasicTagData {
      const tw = raw.getTag();
      // Every scalar field is the property map's first value, as WASI reads
      // it: the scalar view must not depend on which backend is in use
      // (taglib-6ubi.14). Pair components use the SAME component overlay, so
      // `track` is the leading integer of the first number value (never a
      // synthesized "n/t").
      const properties = applyPairOverlay(
        raw.getProperties(),
        pairIntent,
        true,
      );
      return {
        ...basicTagStrings((field) => properties[BASIC_WIRE_KEYS[field]]),
        year: tw.year(),
        track: parseLeadingInt(properties.TRACKNUMBER?.[0] ?? "") ?? 0,
      };
    },
    setTagData(data: Partial<BasicTagData>) {
      // Typed setters are recorded as written values (a rebuild replays them).
      // `track` is a COMPONENT operation (plan §A3), never an eager pair edit.
      const rest: Partial<BasicTagData> = { ...data };
      delete rest.track;
      if (data.track !== undefined) {
        stagePairWrite(
          data.track <= 0
            ? { track: { familyClear: true } }
            : { track: { number: [String(data.track)] } },
        );
      }
      const { entries } = basicTagWriteEntries(rest);
      const keys = Object.keys(entries);
      if (keys.length === 0) return;
      const kind: PropertyWriteKind =
        keys.length === 1 && keys[0] === "comment" ? "comment" : "typedSetter";
      if (raw.isMP4()) {
        applyMp4Write(entries, kind);
        return;
      }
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
