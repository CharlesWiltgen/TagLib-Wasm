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
  PAIR_FAMILIES,
  applyPairOverlay,
  createPairIntentState,
  isPairComponentKey,
  pairFamilyTouched,
  pairIntentFromWire,
  pairIntentHasContent,
  pairIntentWire,
  pairUpdateFromEntries,
  stagePairOperation,
  type PairFamily,
  type PairIntentState,
  type PairIntentTransfer,
  type PairValidationKind,
  type PairWireEntry,
  type PairWriteUpdate,
} from "../utils/pair-intent.ts";
import { PAIR_SPECS } from "../utils/pair-intent-types.ts";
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
import { FileOperationError, MetadataError } from "../errors.ts";
import { copyEditedState } from "./save-copy.ts";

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
  /**
   * Native write-intent delta: the caller's changed keys only, with an empty
   * list as the explicit clear. Never a reconstructed map.
   */
  /**
   * Commit one save's collected pending state: the non-pair delta plus the
   * complete staged pair intent, preflighted and applied together.
   */
  setDelta(
    delta: Record<string, string[]>,
    pairEntries: readonly PairWireEntry[],
    preEntries: readonly { key: string; values: string[] }[],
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

/** @internal Options of {@link wrapEmbindHandle}. */
export interface EmbindWrapOptions {
  /**
   * A factory for a fresh native handle. When present, `save()` commits the
   * collected delta on a working copy derived from the pre-attempt baseline
   * and adopts the result only after it commits (plan §B3.4). Omitted for the
   * reconstruction targets, which are themselves working copies and commit in
   * place.
   */
  readonly createRaw?: () => EmbindFileHandle;
}

/** @internal The wrapper's in-place commit, used by its own working copy. */
export interface WrappedEmbindHandle extends WasmFileHandle {
  /** Commit the collected state on this handle (no further copy). */
  commitInPlace(options?: SaveOptions): boolean;
}

/** @internal Wrap an Embind FileHandle with a Proxy for the data-oriented interface. */
export function wrapEmbindHandle(
  raw: EmbindFileHandle,
  options: EmbindWrapOptions = {},
): WrappedEmbindHandle {
  const createRaw = options.createRaw;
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
  /** Exact freeform atom names the live writes applied (write-time directive). */
  const mp4ItemNames = new Set<string>();
  const writtenFields = new Map<string, readonly string[] | null>();
  let pairIntent: PairIntentState = createPairIntentState();
  const mp4Baseline: Mp4Baseline = createMp4Baseline();
  // DIIN's last representable title/artist write (null = clear), replayed by a
  // reconstruct before the final written value. See src/utils/diin-intent.ts.
  const diinIntent = new Map<string, readonly string[] | null>();
  const encoder = new TextEncoder();

  /**
   * Drop every staged record after a commit. The pair intent, the non-pair
   * written fields, the atom log, the raw ownership mirror and the channel
   * dirtiness all settle together (§B3.7); a post-commit reload failure must
   * never leave one of them replayable.
   */
  const clearStagedState = (): void => {
    atomEdits = new Map();
    mp4ItemNames.clear();
    writtenFields.clear();
    diinIntent.clear();
    stagedId3Strip = undefined;
    pairIntent = createPairIntentState();
    mp4Baseline.clear();
    for (const id of Object.keys(stagedId3v2Frames))
      delete stagedId3v2Frames[id];
    dirtyChannels.clear();
  };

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
    if (writtenFields.size === 0) return base;
    const next: Record<string, string[]> = { ...base };
    for (const [field, values] of writtenFields) {
      const wire = toTagLibKey(field);
      for (const key of Object.keys(next)) {
        if (toTagLibKey(fromTagLibKey(key)) === wire) delete next[key];
      }
      if (values !== null) next[wire] = [...values];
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
    return applyPairOverlay(base, pairIntent, true);
  };

  const projectMp4PairBaseline = (
    props: Record<string, string[]>,
  ): Record<string, string[]> => {
    const next = { ...props };
    for (const family of PAIR_FAMILIES) {
      if (!pairFamilyTouched(pairIntent[family])) continue;
      const key = PAIR_SPECS[family].numberWire;
      delete next[key];
      const baseline = mp4Baseline.get(family);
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
    // Validate the whole candidate BEFORE committing any field, baseline,
    // slot or atom-log entry (plan §A4). A rejected pair component must leave
    // the prior title, the pending edits and the saved bytes untouched
    // (review Critical A4).
    const staged = stageMp4PairOperation(
      pairIntent,
      mp4Baseline,
      update,
      (atom) => raw.getMP4Item(atom),
    );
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
      if (names.size > 0) {
        fields[MP4_ITEM_NAMES_KEY] = [...names];
        for (const name of names) mp4ItemNames.add(name);
      }
      raw.applyMP4PropertyFields(fields);
      for (const edit of plan.effects.edits.values()) {
        assertAtomEdit(
          raw.applyMP4AtomEdit(edit.key, edit.type, edit.values),
          edit.key,
        );
      }
      recordNonPair(rest, kind);
    }
    pairIntent = staged.intent;
    atomEdits = withMp4PairChanges(plan?.log ?? atomEdits, staged.changes);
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
  const buildNativeDelta = (): Record<string, string[]> => {
    const logical = new Map<string, string[]>();
    for (const [field, values] of writtenFields) {
      const canonical = toTagLibKey(field);
      logical.set(canonical, values === null ? [] : [...values]);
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
    const candidate = stagePairOperation(pairIntent, update, pairKind());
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
      const pairEntries = pairIntentHasContent(pairIntent)
        ? pairIntentWire(pairIntent)
        : [];
      // DIIN's last representable value replays BEFORE the final written
      // value (which may be excluded from DIIN), exactly as WASI's
      // writtenState() orders it.
      const preEntries = deferredDiinWrites(diinIntent, writtenFields).map(
        ({ key, values }) => ({ key, values }),
      );
      if (
        Object.keys(delta).length > 0 ||
        pairEntries.length > 0 ||
        preEntries.length > 0
      ) {
        const outcome = raw.setDelta(delta, pairEntries, preEntries);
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
    // failed one keeps it so a retry can replay the same edits.
    if (ok) clearStagedState();
    return ok;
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
      // Never apply a delta to the editing handle's live file (§B3.4): derive
      // a working copy from the pre-attempt bytes, replay the pending state on
      // it, and adopt its output only after it commits. A native failure
      // discards the working copy, so the handle, its bytes and its staged
      // reads stay exactly as they were.
      if (createRaw === undefined) return commitInPlace(options);
      const baseline = raw.getBuffer();
      if (baseline.length === 0) return commitInPlace(options);
      const working = wrapEmbindHandle(createRaw());
      try {
        if (!working.loadFromBuffer(baseline)) {
          throw new FileOperationError(
            "save",
            "Failed to load the pre-attempt file bytes for saving",
          );
        }
        copyEditedState(working, wrapped, true);
        if (!working.commitInPlace(options)) return false;
        const saved = working.getBuffer().slice();
        // A post-commit adoption failure reports without replaying: the
        // pending records settle first (review Critical C-d).
        const adopted = raw.loadFromBuffer(saved);
        clearStagedState();
        if (!adopted) {
          throw new FileOperationError(
            "save",
            "The file was saved, but reloading the committed bytes failed: the committed edits are not replayed. Reopen the file to continue",
          );
        }
        return true;
      } finally {
        working.destroy();
      }
    },
    loadFromBuffer(data: Uint8Array): boolean {
      // Adopting committed bytes is a settlement: the native load resets its
      // pending records, and the staged ones must not outlive them.
      const loaded = raw.loadFromBuffer(data);
      clearStagedState();
      return loaded;
    },
    settlePendingState(): void {
      clearStagedState();
      raw.clearPendingWriteState?.();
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
      const properties = readProperties();
      // The staged DATE write (or its clear) owns the scalar year until the
      // save commits; reading the live tag would surface the pre-write year
      // (review Critical B3.3 staged reads).
      let year = tw.year();
      if (writtenFields.has("date")) {
        const staged = writtenFields.get("date");
        const text = staged?.[0] ?? "";
        year = staged === null ? 0 : Number.parseInt(text.slice(0, 4), 10) || 0;
      }
      return {
        ...basicTagStrings((field) => properties[BASIC_WIRE_KEYS[field]]),
        year,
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
      const props = overlayWrittenFields(raw.getProperties());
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
    getMp4ItemNames(): string[] | undefined {
      return mp4ItemNames.size > 0 ? [...mp4ItemNames] : undefined;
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
  const wrapped = new Proxy(raw as unknown as FileHandle, {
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
  }) as unknown as WrappedEmbindHandle;
  return wrapped;
}
