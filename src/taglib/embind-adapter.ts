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
  RawEventTimingCodes,
  RawLyrics,
  RawPicture,
  RawSynchronizedLyrics,
  WasmFileHandle,
} from "../wasm.ts";
import type { BasicTagData, RawMP4FreeformItem } from "../types/tags.ts";
import type {
  EditedFieldValues,
  MP4AtomEditWire,
} from "../types/mp4-atom-edits.ts";
import { ID3V1_SAVE_MODES, type SaveOptions } from "../types/save-options.ts";
import { fromTagLibKey, toTagLibKey } from "../constants/properties.ts";
import { BASIC_WIRE_KEYS, basicTagStrings } from "../utils/basic-tag.ts";
import {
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
  PAIR_FAMILIES,
  applyPairOverlay,
  isPairComponentKey,
  pairFamilyTouched,
  pairIntentFromWire,
  pairIntentHasContent,
  pairIntentWire,
  pairUpdateFromEntries,
  stagePairOperation,
  type PairIntentTransfer,
  type PairValidationKind,
  type PairWireEntry,
  type PairWriteUpdate,
} from "../utils/pair-intent.ts";
import { PAIR_SPECS } from "../utils/pair-intent-types.ts";
import {
  applyExactMp4Pair,
  loadMp4PairTransfer,
  PAIR_ATOMS,
  stageMp4PairOperation,
  withMp4PairChanges,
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
import { FileOperationError, MetadataError } from "../errors.ts";
import {
  clearWriteRecord,
  createWriteRecord,
  recordWrittenEntries,
  scopedWriteEntries,
  recordBextData,
  recordChapters,
  recordEventTimingCodes,
  recordId3Strip,
  recordId3v2Frames,
  recordIxml,
  recordLyrics,
  recordMp4ItemRemovals,
  recordPictureWrite,
  recordRatings,
  recordSynchronizedLyrics,
  structuredChannelTouched,
  type WriteRecord,
} from "./write-record/index.ts";

/**
 * Reads that answer from the native tag object. After a post-commit reload
 * failure that object still describes the pre-commit file, so these must not
 * report it as current (the committed output is preserved separately).
 */
const STALE_READ_METHODS: Readonly<Record<string, true>> = {
  getProperties: true,
  getProperty: true,
  getBasicSurface: true,
  getTagData: true,
  getTag: true,
  getMP4Item: true,
  hasMP4Item: true,
  getMP4FreeformItems: true,
  getMP4AtomPropertyMap: true,
  getBuffer: true,
  getPictures: true,
  getChapters: true,
  getSynchronizedLyrics: true,
  getEventTimingCodes: true,
  getBextData: true,
  getIxml: true,
  hasId3Tags: true,
  getRatings: true,
  getLyrics: true,
  getId3v2Frames: true,
};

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
  loadFromBuffer(data: Uint8Array): boolean;
  /** Native pending-state reset after an external commit. */
  clearPendingWriteState?(): void;
  /** The current file bytes (the pre-attempt baseline for a save). */
  getBuffer(): Uint8Array;
  /** True when the last native save wrote the file but its reload failed. */
  wasLastSaveCommitted?(): boolean;
  /** Release the native handle. */
  destroy(): void;
  getFormat(): string;
  /** Intrinsic pair-validation capability: 0 separate, 1 MP4, 2 folding. */
  getPairValidationKind(): number;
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
  /** `tag()`'s five scalars, projected per tag (wire key -> one value). */
  getBasicSurface(): Record<string, string>;
  /** The wire keys whose selected owner holds more than one value. */
  getBasicSurfaceMulti?(): string[];
  /**
   * Commit one save's collected pending state: the non-pair delta plus the
   * complete staged pair intent, preflighted and applied together.
   *
   * `entries` is the same ordered `_delta` list the WASI wire carries: one
   * entry per scoped write, `tagSet` marking a scalar `tag()` setter (a
   * TagUnion broadcast) and its absence a property-map write (the format's
   * `File::setProperties` ownership). A field may appear twice; the native
   * expansion applies them in this order.
   */
  setDelta(
    entries: readonly {
      key: string;
      values: string[];
      remove?: boolean;
      tagSet?: true;
    }[],
    pairEntries: readonly PairWireEntry[],
  ): EmbindDeltaOutcome;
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

/** @internal A wrapped Embind handle (the library-owned view). */
export type WrappedEmbindHandle = WasmFileHandle;

/** @internal Wrap an Embind FileHandle with a Proxy for the data-oriented interface. */
export function wrapEmbindHandle(raw: EmbindFileHandle): WrappedEmbindHandle {
  // The shared pending-write record: every setter captures the caller's
  // arguments here (structured channels, raw directives, properties, pair
  // state and atom ownership). A save reconstruction replays it verbatim; it
  // never reads a value back from this handle's getters.
  const record = createWriteRecord();
  // Mirrors WasiFileHandle.destroyed: destroy() is idempotent, and the flag
  // makes the released state observable for parity tests (taglib-t4sn).
  let destroyed = false;
  // A post-commit reload failure: the native tag object still describes the
  // pre-commit file, so reads must fail rather than report it as current.
  let invalidated: string | null = null;
  const COMMITTED_UNREADABLE =
    "The file was saved, but the committed bytes could not be reloaded: reopen the file to continue";
  const encoder = new TextEncoder();

  /**
   * Drop every pending record after a commit (§B3.7); a post-commit reload
   * failure must never leave one of them replayable.
   */
  const clearStagedState = (): void => {
    clearWriteRecord(record);
  };

  /** Atom types from the live freeform list plus pending exact writes. */
  const atomTypes = (): Map<string, number> => {
    const types = new Map<string, number>();
    for (const item of raw.getMP4FreeformItems()) {
      types.set(`----:${item.mean}:${item.name}`, item.type);
    }
    for (const [key, edit] of record.atomEdits) {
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
    // A typed setter is TagLib's TagUnion::set* (broadcast); a property-map
    // write follows the format's File::setProperties subset.
    recordWrittenEntries(record, entries, kind);
  };

  const pairKind = (): PairValidationKind => {
    switch (raw.getPairValidationKind()) {
      case 1:
        return "mp4";
      case 2:
        return "folding";
      default:
        return "separate";
    }
  };

  /**
   * The staged non-pair property writes as a read overlay over the live map.
   * Nothing is applied at write time (plan §B3 step 1): every collected entry
   * — pair and non-pair alike — commits at the save against one preflight, so
   * a native rejection leaves this handle and the destination untouched and
   * the complete accepted operation staged for retry (review Critical B3.3-4).
   */
  const overlayWrittenFields = (
    base: Record<string, string[]>,
  ): Record<string, string[]> => {
    if (record.writtenFields.size === 0) return base;
    const next: Record<string, string[]> = { ...base };
    for (const [field, write] of record.writtenFields) {
      const wire = toTagLibKey(field);
      for (const key of Object.keys(next)) {
        if (toTagLibKey(fromTagLibKey(key)) === wire) delete next[key];
      }
      if (write.values !== null) next[wire] = [...write.values];
    }
    return next;
  };

  /**
   * MP4's staged property projection starts from the ORIGINAL atom set with
   * pending exact replacements applied (the retained baseline), never from the
   * resolved pair edit this wrapper already wrote to the live atom (plan §B2).
   * The component-slot overlay then applies on top.
   */
  /** The staged read surface: collected non-pair writes plus pair slots. */
  const readProperties = (): Record<string, string[]> => {
    const base = raw.isMP4()
      ? projectMp4PairBaseline(raw.getProperties())
      : overlayWrittenFields(raw.getProperties());
    return applyPairOverlay(base, record.pairIntent, true);
  };

  const projectMp4PairBaseline = (
    props: Record<string, string[]>,
  ): Record<string, string[]> => {
    const next = { ...props };
    for (const family of PAIR_FAMILIES) {
      if (!pairFamilyTouched(record.pairIntent[family])) continue;
      const key = PAIR_SPECS[family].numberWire;
      delete next[key];
      const baseline = record.mp4Baseline.get(family);
      if (baseline === undefined || baseline === null) continue;
      const slash = baseline.indexOf("/");
      const numberText = slash === -1 ? baseline : baseline.slice(0, slash);
      const totalText = slash === -1 ? "" : baseline.slice(slash + 1);
      const total = Number.parseInt(totalText, 10);
      next[key] = [total ? `${numberText}/${totalText}` : numberText];
    }
    return next;
  };

  /** Stage a pair-only operation. Embind applies it at save, not here. */
  const stagePairWrite = (update: PairWriteUpdate): void => {
    if (raw.isMP4()) {
      const staged = stageMp4PairOperation(
        record.pairIntent,
        record.mp4Baseline,
        update,
        (atom) => raw.getMP4Item(atom),
      );
      record.pairIntent = staged.intent;
      record.atomEdits = withMp4PairChanges(record.atomEdits, staged.changes);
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
    record.pairIntent = stagePairOperation(
      record.pairIntent,
      update,
      pairKind(),
      true,
    );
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
    // Validate the whole candidate BEFORE committing any field, baseline,
    // slot or atom-log entry (plan §A4). A rejected pair component must leave
    // the prior title, the pending edits and the saved bytes untouched
    // (review Critical A4).
    const staged = stageMp4PairOperation(
      record.pairIntent,
      record.mp4Baseline,
      update,
      (atom) => raw.getMP4Item(atom),
    );
    let plan: PlannedPropertyWrite | undefined;
    if (Object.keys(rest).length > 0) {
      plan = planPropertyWrite(
        { _mp4Freeform: raw.getMP4FreeformItems() },
        record.atomEdits,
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
    record.pairIntent = staged.intent;
    record.atomEdits = withMp4PairChanges(
      plan?.log ?? record.atomEdits,
      staged.changes,
    );
    for (const change of staged.changes) {
      assertAtomEdit(
        raw.applyMP4AtomEdit(
          change.atom,
          1,
          change.value === undefined || change.value === null
            ? []
            : [encoder.encode(change.value)],
        ),
        change.atom,
      );
    }
  };

  /**
   * Build the native write-intent delta from the staged written fields.
   *
   * Only the changed keys cross the boundary — never the remaining property
   * map — so the native side applies exactly what the caller wrote during this
   * save. Alias spellings of the edited fields are cleared too, computed from
   * the live map at commit time (decision taglib-ry0r).
   */
  const buildNativeDelta = (): {
    key: string;
    values: string[];
    remove: boolean;
    tagSet?: true;
  }[] => {
    const spellings = new Map<string, string[]>();
    for (const key of Object.keys(raw.getProperties())) {
      const field = toTagLibKey(fromTagLibKey(key));
      const keys = spellings.get(field);
      if (keys === undefined) spellings.set(field, [key]);
      else keys.push(key);
    }
    const scoped = scopedWriteEntries(record.writtenFields);
    const canonicalKeys = new Set(
      scoped.map((entry) => toTagLibKey(entry.field)),
    );
    const delta: {
      key: string;
      values: string[];
      remove: boolean;
      tagSet?: true;
    }[] = [];
    for (const entry of scoped) {
      const canonical = toTagLibKey(entry.field);
      const values = entry.values === null ? [] : [...entry.values];
      const scope = entry.tagSet ? { tagSet: true as const } : {};
      delta.push({
        key: canonical,
        values,
        remove: values.length === 0,
        ...scope,
      });
      for (const existing of spellings.get(canonical) ?? []) {
        if (existing !== canonical && !canonicalKeys.has(existing)) {
          delta.push({ key: existing, values: [], remove: true, ...scope });
        }
      }
    }
    return delta;
  };

  /**
   * Stage a non-MP4 operation: intrinsic pair validation first, then record
   * the non-pair write. NOTHING reaches the native handle before the save, so
   * one mixed operation has one failure boundary on both backends (plan §B3;
   * review Critical B3.3-4).
   */
  const applyNonMp4Write = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): void => {
    const { rest, update } = splitPairEntries(entries);
    // The call's TagLib entry point is the pair components' scope too: a
    // typed setter broadcasts, a property-map write follows the subset.
    const candidate = stagePairOperation(
      record.pairIntent,
      update,
      pairKind(),
      kind !== "propertyMap",
    );
    recordNonPair(rest, kind);
    // DIIN is written by the scalar tag() setters only (TagUnion::set*); a
    // property-map write follows DSDIFF's File::setProperties subset (ID3v2).
    if (kind !== "propertyMap" && raw.getFormat() === "DSDIFF") {
      recordDiinIntent(record.diinIntent, rest);
    }
    record.pairIntent = candidate;
  };

  const writeProperty = (key: string, value: string): void => {
    const update = { [key]: value === "" ? [] : [value] };
    if (raw.isMP4()) {
      applyMp4Write(update, "propertyMap");
      return;
    }
    applyNonMp4Write(update, "propertyMap");
  };

  /**
   * Commit the collected state on THIS handle. This is the working-copy
   * commit, not the public save: the caller already derived this handle from a
   * baseline, and no further copy is made.
   */
  const commitInPlace = (options?: SaveOptions): boolean => {
    // One native commit for the whole collected operation (plan §B3): the
    // non-pair delta and the pair intent are preflighted and applied together,
    // so a native rejection leaves the handle and the destination untouched
    // and the complete accepted operation staged for retry. MP4 already
    // resolved its atom edits in TS.
    if (!raw.isMP4()) {
      const delta = buildNativeDelta();
      const pairEntries = pairIntentHasContent(record.pairIntent)
        ? pairIntentWire(record.pairIntent)
        : [];
      // DIIN's last representable SCALAR value replays BEFORE the final
      // written value (which may be excluded from DIIN), exactly as WASI's
      // writtenState() orders it.
      const deferred = deferredDiinWrites(
        record.diinIntent,
        record.writtenFields,
      ).map(({ key, values }) => ({
        key,
        values,
        remove: values.length === 0,
        tagSet: true as const,
      }));
      const entries = [...deferred, ...delta];
      if (entries.length > 0 || pairEntries.length > 0) {
        const outcome = raw.setDelta(entries, pairEntries);
        if (!outcome.ok) {
          throw new MetadataError(
            "write",
            `Cannot apply ${outcome.tag} property "${outcome.key}": ${outcome.code}`,
            undefined,
            { code: outcome.code },
          );
        }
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
    // failed one keeps it so a retry can replay the same edits — UNLESS the
    // native commit itself succeeded and only the reload failed: that is a
    // committed-but-unreadable outcome, not a retryable rejection.
    if (ok) {
      clearStagedState();
      return true;
    }
    if (raw.wasLastSaveCommitted?.() === true) {
      clearStagedState();
      invalidated = COMMITTED_UNREADABLE;
      throw new FileOperationError("save", COMMITTED_UNREADABLE);
    }
    return false;
  };

  const overrides: Record<string, unknown> = {
    commitInPlace,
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
          record.pairIntent,
          record.mp4Baseline,
          record.atomEdits,
          key === "trkn" ? "track" : "disc",
          value === "" ? null : value,
        );
        record.pairIntent = exact.pairIntent;
        record.atomEdits = exact.log;
        assertAtomEdit(raw.setMP4Item(key, value), key);
        return;
      }
      assertAtomEdit(raw.setMP4Item(key, value), key);
      record.atomEdits = withAtomEdit(record.atomEdits, {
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
          record.pairIntent,
          record.mp4Baseline,
          record.atomEdits,
          key === "trkn" ? "track" : "disc",
          null,
        );
        record.pairIntent = exact.pairIntent;
        record.atomEdits = exact.log;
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
      record.atomEdits = withAtomEdit(record.atomEdits, {
        key,
        type: removed?.type ?? record.atomEdits.get(key)?.type ?? 1,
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
      let log = record.atomEdits;
      for (const atom of new Set([...previous.keys(), ...next.keys()])) {
        const was = previous.get(atom) ?? [];
        const now = next.get(atom) ?? [];
        if (sameGroup(was, now)) continue;
        const type = now[0]?.type ?? was[0]?.type ?? 1;
        const values = now.map((item) => new Uint8Array(item.value));
        log = withAtomEdit(log, { key: atom, type, values });
        assertAtomEdit(raw.applyMP4AtomEdit(atom, type, values), atom);
      }
      record.atomEdits = log;
    },
    isFieldDirty(field: string): boolean | undefined {
      return structuredChannelTouched(record.structured, field);
    },
    save(options?: SaveOptions): boolean {
      // The handle commits its own collected state. A native failure keeps
      // the staged writes for the caller's retry.
      return commitInPlace(options);
    },
    loadFromBuffer(data: Uint8Array): boolean {
      // Adopting committed bytes is a settlement: the native load resets its
      // pending records, and the staged ones must not outlive them. A failed
      // adoption after a destination commit is committed-but-unreadable: the
      // committed intent is burned and reads must not report stale state.
      try {
        const loaded = raw.loadFromBuffer(data);
        clearStagedState();
        invalidated = loaded ? null : COMMITTED_UNREADABLE;
        return loaded;
      } catch (error) {
        clearStagedState();
        invalidated = COMMITTED_UNREADABLE;
        throw error;
      }
    },
    getProperties(): Record<string, string[]> {
      return readProperties();
    },
    getProperty(key: string): string {
      // The scalar read must see the staged write too (day/month, typed
      // `year`, and the MP4 standard-atom fallback all call this).
      const wire = toTagLibKey(fromTagLibKey(key));
      return readProperties()[wire]?.[0] ?? "";
    },
    getMP4Item(key: string): string {
      if (key === "trkn" || key === "disk") {
        const edit = record.atomEdits.get(key);
        if (edit !== undefined) {
          return edit.values.length === 0 ? "" : renderItemValue(key, edit);
        }
      }
      return raw.getMP4Item(key);
    },
    hasMP4Item(key: string): boolean {
      if (key === "trkn" || key === "disk") {
        const edit = record.atomEdits.get(key);
        if (edit !== undefined) return edit.values.length > 0;
      }
      return raw.hasMP4Item ? raw.hasMP4Item(key) : raw.getMP4Item(key) !== "";
    },
    setPairIntent(transfer: PairIntentTransfer): void {
      if (raw.isMP4()) {
        record.pairIntent = loadMp4PairTransfer(record.mp4Baseline, transfer);
      } else {
        record.pairIntent = pairIntentFromWire(transfer.entries);
      }
    },
    stagePairWrite,
    isScalarMultiValue(field: string): boolean {
      const marker = raw.getBasicSurfaceMulti?.() ?? [];
      const wire = BASIC_WIRE_KEYS[field as keyof typeof BASIC_WIRE_KEYS];
      if (wire === undefined) return false;
      return Array.isArray(marker) && marker.includes(wire);
    },
    getTagData(): BasicTagData {
      const tw = raw.getTag();
      // The five string fields are the union's per-tag projection (first tag
      // with a non-empty value, that entry's first value), the same read WASI
      // projects from its snapshot (taglib-kabx). Staged writes overlay it as
      // captured intent; they never re-derive the projection.
      const surface: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(raw.getBasicSurface())) {
        surface[key] = [value];
      }
      const basics = overlayWrittenFields(surface);
      // Year/track keep the DATE/TRACK numeric mirrors. The staged DATE write
      // (or its clear) owns the scalar year until the save commits; reading
      // the live tag would surface the pre-write year (review Critical B3.3
      // staged reads).
      const properties = readProperties();
      let year = tw.year();
      const stagedDate = record.writtenFields.get("date");
      if (stagedDate !== undefined) {
        const text = stagedDate.values?.[0] ?? "";
        year =
          stagedDate.values === null
            ? 0
            : Number.parseInt(text.slice(0, 4), 10) || 0;
      }
      // The union's numeric projection (TagUnion::track), not the primary
      // property map: an ID3v1-only track beside a nonempty ID3v2 is real.
      // A staged pair write owns the read until the save commits.
      const track = pairFamilyTouched(record.pairIntent.track)
        ? (parseLeadingInt(properties.TRACKNUMBER?.[0] ?? "") ?? 0)
        : tw.track();
      return {
        ...basicTagStrings((field) => basics[BASIC_WIRE_KEYS[field]]),
        year,
        track,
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
      // The staged record owns the value once the caller wrote it: the native
      // getter cannot see a channel a fresh tag has not committed yet.
      const captured = record.structured.bextData;
      if (captured !== undefined) {
        if (captured === null || captured.length === 0) return undefined;
        return new Uint8Array(captured);
      }
      const v = (raw as unknown as { getBextData(): unknown }).getBextData();
      if (v === undefined || v === null) return undefined;
      const u8 =
        v instanceof Uint8Array ? v : new Uint8Array(v as ArrayLike<number>);
      return u8.length > 0 ? u8 : undefined;
    },
    setBextData(data: Uint8Array | null) {
      recordBextData(record, data ?? null);
      (
        raw as unknown as { setBextData(d: Uint8Array | null): void }
      ).setBextData(data ?? null);
    },
    getIxml(): string | undefined {
      const captured = record.structured.ixml;
      if (captured !== undefined) {
        return captured === null || captured.length === 0
          ? undefined
          : captured;
      }
      const v = (raw as unknown as { getIxml(): unknown }).getIxml();
      return typeof v === "string" && v.length > 0 ? v : undefined;
    },
    setIxml(data: string | null) {
      recordIxml(record, data ?? null);
      (raw as unknown as { setIxml(d: string | null): void }).setIxml(
        data ?? null,
      );
    },
    // Emscripten exposes USLT only through the PropertyMap "LYRICS" key (no
    // dedicated Embind binding), so bridge get/setLyrics to get/setProperties.
    // Text only — language/description are not surfaced by the PropertyMap.
    getLyrics(): RawLyrics[] {
      const props = overlayWrittenFields(raw.getProperties());
      return (props["LYRICS"] ?? []).map((text) => ({
        text,
        description: "",
        language: "",
      }));
    },
    setLyrics(lyrics: RawLyrics[]) {
      recordLyrics(record, lyrics);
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
    getPictures(): RawPicture[] {
      return (raw as unknown as { getPictures(): RawPicture[] }).getPictures();
    },
    setPictures(pictures: RawPicture[]) {
      recordPictureWrite(record, { kind: "set", pictures });
      (raw as unknown as { setPictures(p: RawPicture[]): void }).setPictures(
        pictures,
      );
    },
    addPicture(picture: RawPicture) {
      recordPictureWrite(record, { kind: "add", picture });
      (raw as unknown as { addPicture(p: RawPicture): void }).addPicture(
        picture,
      );
    },
    removePictures() {
      recordPictureWrite(record, { kind: "remove" });
      (raw as unknown as { removePictures(): void }).removePictures();
    },
    setChapters(chapters: RawChapter[], mp4ChapterStyle: string) {
      // The style is captured exactly as the caller expressed it: the getter
      // reports one representation and cannot reconstruct "both".
      recordChapters(record, chapters, mp4ChapterStyle);
      (
        raw as unknown as {
          setChapters(c: RawChapter[], style: string): void;
        }
      ).setChapters(chapters, mp4ChapterStyle);
    },
    setSynchronizedLyrics(entries: RawSynchronizedLyrics[]) {
      recordSynchronizedLyrics(record, entries);
      (
        raw as unknown as {
          setSynchronizedLyrics(v: RawSynchronizedLyrics[]): void;
        }
      ).setSynchronizedLyrics(entries);
    },
    getSynchronizedLyrics(): RawSynchronizedLyrics[] {
      const captured = record.structured.synchronizedLyrics;
      if (captured === undefined) {
        return (
          raw as unknown as {
            getSynchronizedLyrics(): RawSynchronizedLyrics[];
          }
        ).getSynchronizedLyrics();
      }
      return captured.map((entry) => ({
        ...entry,
        lines: entry.lines.map((line) => ({ ...line })),
      }));
    },
    setEventTimingCodes(codes: RawEventTimingCodes | null) {
      recordEventTimingCodes(record, codes);
      (
        raw as unknown as {
          setEventTimingCodes(v: RawEventTimingCodes | null): void;
        }
      ).setEventTimingCodes(codes);
    },
    getEventTimingCodes(): RawEventTimingCodes | undefined {
      const captured = record.structured.eventTimingCodes;
      if (captured !== undefined) {
        return captured === null
          ? undefined
          : {
              ...captured,
              events: captured.events.map((event) => ({ ...event })),
            };
      }
      return (
        raw as unknown as {
          getEventTimingCodes(): RawEventTimingCodes | undefined;
        }
      ).getEventTimingCodes();
    },
    getRatings(): { rating: number; email: string; counter: number }[] {
      // MP4's rating IS the freeform RATING atom (a `%.6g` string), and the
      // eager write plus any later exact item edit are that atom's authority;
      // the native read already reports the atom the save will write. The
      // captured channel answers the other formats, where a fresh ID3v2 tag
      // is invisible to the native getter until the file is saved.
      const captured = record.structured.ratings;
      if (captured !== undefined && !raw.isMP4()) {
        return captured.map((entry) => ({
          rating: entry.rating,
          email: entry.email ?? "",
          counter: entry.counter ?? 0,
        }));
      }
      return (
        raw as unknown as {
          getRatings(): { rating: number; email: string; counter: number }[];
        }
      ).getRatings();
    },
    // The ratings channel is authoritative over a pending RATING item edit,
    // exactly as WASI's setRatings makes it (the write mirrors the atom).
    setRatings(
      ratings: { rating: number; email?: string; counter?: number }[],
    ) {
      recordRatings(record, ratings);
      if (record.atomEdits.has(RATING_ATOM)) {
        const next = new Map(record.atomEdits);
        next.delete(RATING_ATOM);
        record.atomEdits = next;
      }
      // The raw Embind class declares setRatings on its C++ prototype only.
      const ratingsHandle = raw as unknown as {
        setRatings(v: typeof ratings): void;
      };
      ratingsHandle.setRatings(ratings);
    },
    setId3v2Frames(id: string, data: Uint8Array[]) {
      recordId3v2Frames(record, id, data);
      (
        raw as unknown as {
          setId3v2Frames(id: string, data: Uint8Array[]): void;
        }
      ).setId3v2Frames(id, data);
    },
    removeId3v2Frames(id: string) {
      recordId3v2Frames(record, id, []);
      (
        raw as unknown as { removeId3v2Frames(id: string): void }
      ).removeId3v2Frames(id);
    },
    getStagedId3v2Frames(): Record<string, Uint8Array[]> | undefined {
      if (record.stagedId3v2Frames.size === 0) return undefined;
      const staged: Record<string, Uint8Array[]> = {};
      for (const [id, bodies] of record.stagedId3v2Frames) {
        staged[id] = bodies.map((body) => new Uint8Array(body));
      }
      return staged;
    },
    hasId3Tags(): { v1: boolean; v2: boolean } {
      const v = (raw as unknown as { hasId3Tags(): unknown }).hasId3Tags();
      if (!v || typeof v !== "object") return { v1: false, v2: false };
      const o = v as { v1?: unknown; v2?: unknown };
      return { v1: o.v1 === true, v2: o.v2 === true };
    },
    stripId3Tags(opts: { v1: boolean; v2: boolean }) {
      recordId3Strip(record, opts);
      (
        raw as unknown as {
          stripId3Tags(o: { v1: boolean; v2: boolean }): void;
        }
      ).stripId3Tags(opts);
    },
    setStagedId3Strip(opts: { v1: boolean; v2: boolean }): void {
      recordId3Strip(record, opts);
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
      recordMp4ItemRemovals(record, removals);
      const handle = raw as unknown as { removeMP4Item(name: string): void };
      for (const name of removals) handle.removeMP4Item(name);
    },
    getMP4FreeformItems(): RawMP4FreeformItem[] {
      return raw.getMP4FreeformItems();
    },
    getWriteRecord(): WriteRecord {
      return record;
    },
    getMp4AtomEdits(): MP4AtomEditWire[] {
      return [...record.atomEdits.values()].map((edit): MP4AtomEditWire => [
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
      record.atomEdits = log;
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
        [...record.writtenFields].map(([field, write]) => [
          field,
          write.values === null ? null : [...write.values],
        ]),
      );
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
  const wrapped = new Proxy(raw as unknown as FileHandle, {
    get(target, prop, receiver) {
      if (
        invalidated !== null &&
        typeof prop === "string" &&
        Object.hasOwn(STALE_READ_METHODS, prop)
      ) {
        const message = invalidated;
        return () => {
          throw new FileOperationError("read", message);
        };
      }
      const resolved: unknown =
        prop in overrides
          ? overrides[prop as string]
          : Reflect.get(target, prop, receiver);
      return typeof resolved === "function" && !(prop in overrides)
        ? (resolved as (...args: unknown[]) => unknown).bind(target)
        : resolved;
    },
  }) as unknown as WrappedEmbindHandle;
  return wrapped;
}
