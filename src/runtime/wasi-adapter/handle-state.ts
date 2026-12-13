/**
 * Handle state and lifecycle for the WASI FileHandle.
 *
 * The WasiFileHandle class owns destruction guarding and delegates here;
 * this module's branching logic is testable without a Wasm module (pass a
 * stub state/wasi). Extracted from file-handle.ts in the taglib-1dfc split.
 */

import type { WasiModule } from "./types.ts";
import {
  id3SaveDirectives,
  type SaveOptions,
} from "../../types/save-options.ts";
import { decodeMessagePack } from "../../msgpack/decoder.ts";
import {
  remapKeysFromTagLib,
  toTagLibKey,
} from "../../constants/properties.ts";
import {
  deferredDiinWrites,
  type DiinIntent,
} from "../../utils/diin-intent.ts";
import { type AliasRecord, collectAliasSpellings } from "./alias-spellings.ts";
import { isMP4 } from "./audio-properties.ts";
import {
  CHANNEL_KEYS,
  preserveEmptyValues,
  type StructuredChannel,
} from "./tag-keys.ts";
import {
  clearWriteRecord,
  createWriteRecord,
  type WriteRecord,
} from "../../taglib/write-record/index.ts";
import type { AtomEditState } from "./mp4-effective-state.ts";
import { buildWriteDelta } from "./write-delta.ts";
import * as wasmIo from "./wasm-io.ts";

/**
 * The mutable handle state: source bytes/path + the tag-data snapshot, plus
 * the shared pending-write record every setter captures into.
 */
export interface HandleState extends AtomEditState, WriteRecord {
  wasi: WasiModule;
  filePath: string | null;
  /** Fields the file holds under alias spellings, as read (taglib-ry0r). */
  aliases: Map<string, AliasRecord>;
  /** The path whose native write completed in the last save attempt. */
  lastCommittedPath: string | null;
  /** A post-commit reload failed: reads must not serve the pre-commit state. */
  projectionInvalid: boolean;
}

export function createHandleState(wasi: WasiModule): HandleState {
  return {
    ...createWriteRecord(),
    wasi,
    fileData: null,
    filePath: null,
    tagData: null,
    aliases: new Map(),
    lastCommittedPath: null,
    projectionInvalid: false,
  };
}

/** Decode a read into the snapshot, recording alias spellings before remap. */
function loadSnapshot(state: HandleState, bytes: Uint8Array): void {
  const raw = decodeMessagePack<Record<string, unknown>>(bytes);
  state.aliases = collectAliasSpellings(raw);
  state.tagData = preserveEmptyValues(remapKeysFromTagLib(raw));
  clearWriteRecord(state);
}

/**
 * Drop every pending mutation. A successful WRITE has committed them; the
 * reload that follows only refreshes the read snapshot, so clearing first
 * keeps a reload failure atomic — committed mutations are never replayed.
 */
function clearPendingWrites(state: HandleState): void {
  clearWriteRecord(state);
  // Write directives live on the snapshot, not the dirty set; a committed
  // save that reloads must not leave them available to a later `writtenState`
  // replay if the reload itself fails (§B3.7, review Important D6).
  if (state.tagData) {
    const next: Record<string, unknown> = { ...state.tagData };
    delete next.id3v2Frames;
    delete next._stripId3;
    delete next._mp4ItemNames;
    delete next._mp4ItemRemovals;
    state.tagData = next as HandleState["tagData"];
  }
}

/** Drop every pending write record after an external commit (§B3.7-8). */
export function settlePendingState(state: HandleState): void {
  clearPendingWrites(state);
}

/**
 * Invalidate the read projection after the destination committed but the
 * committed bytes could not be reloaded. Subsequent reads must not report the
 * pre-commit tag state as if it were current; the committed storage (the
 * buffer or the path) is kept so a later save still has a destination.
 */
export function invalidateReadProjection(state: HandleState): void {
  state.projectionInvalid = true;
}

/**
 * Adopt a committed save into a buffer-mode handle. Never rolls the commit
 * back — a failed refresh leaves the handle invalidated for reads and returns
 * false. A path-mode handle reloads its committed path instead.
 */
export function adoptCommitted(state: HandleState, bytes: Uint8Array): boolean {
  try {
    loadBuffer(state, bytes);
    return true;
  } catch {
    invalidateReadProjection(state);
    return false;
  }
}

function readSnapshot(state: HandleState): Uint8Array {
  return state.filePath !== null
    ? wasmIo.readTagsFromWasmPath(state.wasi, state.filePath)
    : wasmIo.readTagsFromWasm(state.wasi, state.fileData ?? new Uint8Array(0));
}

/**
 * Settle the handle into the file a successful save wrote.
 *
 * The reload is UNCONDITIONAL for every format. The cached snapshot is what
 * the next save ships, and a save can change the file in ways the snapshot
 * does not describe: TagLib may normalize a written value, and a raw ID3v2
 * frame write bypasses the snapshot entirely — a raw APIC changes the PICTURE
 * channel while `id3v2Frames` only stages the frame (taglib-6ubi.9). Reading
 * the written source back is the same state a reopened handle gets. The MP4
 * delta model relies on it too: the ratings channel is not a "written field",
 * so an edit-only reload reverted a rating on the next save (ADR-010 N2).
 */
function settleAfterSave(state: HandleState): void {
  clearPendingWrites(state);
  try {
    loadSnapshot(state, readSnapshot(state));
    state.projectionInvalid = false;
  } catch (error) {
    // The native write committed; only the read projection failed.
    invalidateReadProjection(state);
    throw error;
  }
}

/** Read + decode + normalize a buffer source into the snapshot. */
export function loadBuffer(state: HandleState, buffer: Uint8Array): void {
  state.fileData = buffer;
  state.projectionInvalid = false;
  // Settle BEFORE decoding: this is the external-commit adoption path, and a
  // read/decode failure after the destination write must never leave the
  // committed edits replayable (§B3.7, review Critical C-d).
  clearPendingWrites(state);
  loadSnapshot(state, wasmIo.readTagsFromWasm(state.wasi, buffer));
}

/** Read + decode + normalize a path source into the snapshot. */
export function loadPath(state: HandleState, path: string): void {
  state.filePath = path;
  state.projectionInvalid = false;
  clearPendingWrites(state);
  loadSnapshot(state, wasmIo.readTagsFromWasmPath(state.wasi, path));
}

export function isValid(state: HandleState): boolean {
  return (
    (state.fileData !== null && state.fileData.length > 0) ||
    (state.filePath !== null && state.tagData !== null)
  );
}

/**
 * The MP4 save map: exactly the state the caller changed (taglib-6ubi.22).
 *
 * Written property fields are the only property keys that cross; a field is
 * carried under its TagLib wire key and a cleared field as an empty list.
 * Only dirty structured channels ride along, and the exact-atom directives
 * (`_mp4ItemNames`, `_mp4ItemRemovals`, `_mp4ItemValues`) are explicit write
 * state. The read snapshot itself is never sent, so a save cannot rewrite an
 * atom the caller did not touch.
 */
function mp4WrittenState(state: HandleState): Record<string, unknown> {
  const outgoing: Record<string, unknown> = {};
  for (const [field, values] of state.writtenFields) {
    outgoing[toTagLibKey(field)] = values === null ? [] : [...values];
  }
  for (const keys of channelKeys(state)) {
    for (const key of keys) outgoing[key] = state.tagData?.[key];
  }
  for (const key of ["_mp4ItemNames", "_mp4ItemRemovals"]) {
    if (state.tagData?.[key] !== undefined) outgoing[key] = state.tagData[key];
  }
  return outgoing;
}

/**
 * The non-MP4 save map: the written-value delta plus the write-time channels
 * that are not properties (structured fields, raw ID3v2 frames, strip).
 *
 * The read snapshot never crosses: unchanged fields are not written, not
 * rewritten, and not removed anywhere (write-intent Task 8).
 */
function writtenState(state: HandleState): Record<string, unknown> {
  const outgoing: Record<string, unknown> = {};
  // DIIN's last representable write replays BEFORE the final written values:
  // when the final title/artist is excluded from DIIN, the physical chunk must
  // still show the last value it could carry (both backends).
  const deferred = deferredDiinWrites(
    state.diinIntent,
    state.writtenFields,
  ).map(({ key, values }) => ({
    key: toTagLibKey(key),
    values,
    remove: values.length === 0,
  }));
  const delta = [
    ...deferred,
    ...buildWriteDelta(state.writtenFields, state.aliases, state.pairIntent),
  ];
  if (delta.length > 0) outgoing._delta = delta;
  for (const keys of channelKeys(state)) {
    for (const key of keys) outgoing[key] = state.tagData?.[key];
  }
  const tagData = state.tagData ?? {};
  if (tagData.id3v2Frames !== undefined) {
    outgoing.id3v2Frames = tagData.id3v2Frames;
  }
  if (tagData._stripId3 !== undefined) outgoing._stripId3 = tagData._stripId3;
  return outgoing;
}

/** The structured channels the record captured, in its fixed wire order. */
function touchedChannels(state: HandleState): StructuredChannel[] {
  const channels: StructuredChannel[] = [];
  const write = state.structured;
  if (write.pictureOps.length > 0) channels.push("pictures");
  if (write.ratings !== undefined) channels.push("ratings");
  if (write.chapters !== undefined) channels.push("chapters");
  if (write.synchronizedLyrics !== undefined) {
    channels.push("synchronizedLyrics");
  }
  if (write.eventTimingCodes !== undefined) channels.push("eventTimingCodes");
  if (write.bextData !== undefined) channels.push("bextData");
  if (write.ixml !== undefined) channels.push("ixml");
  return channels;
}

/** The wire keys of the channels the record captured. */
function channelKeys(state: HandleState): string[][] {
  const entries: string[][] = [];
  for (const channel of touchedChannels(state)) {
    entries.push(
      CHANNEL_KEYS[channel].filter((key) => state.tagData?.[key] !== undefined),
    );
  }
  return entries;
}

export function save(state: HandleState, options?: SaveOptions): boolean {
  if (!state.tagData) return false;

  // One attempt at a time: a path write that lands before a reload failure is
  // recorded for the commit coordinator's recovery baseline.
  state.lastCommittedPath = null;

  // Save options are one-shot write directives: ride a copy so they cannot
  // leak into the next save. No set fields means the historical save path.
  const directives = options ? id3SaveDirectives(options) : {};
  // MP4 saves are a DELTA, not a snapshot replay (taglib-6ubi.22): only the
  // fields the caller wrote and the structured channels it changed cross the
  // boundary. Untouched atoms are never re-encoded, so the replace-style
  // PropertyMap write cannot canonicalize or delete them.
  const mp4 = isMP4(state.tagData, state.fileData);
  const base = mp4 ? mp4WrittenState(state) : writtenState(state);
  const tagData: Record<string, unknown> = { ...base, ...directives };
  if (mp4 && state.atomEdits.size > 0) {
    // ADR-010 decision 4: the log crosses as [key, type, values] entries and
    // replays as the LAST mutation before the save.
    tagData._mp4AtomEdits = [...state.atomEdits.values()].map((edit) => [
      edit.key,
      edit.type,
      edit.values,
    ]);
  }

  if (state.filePath) {
    const ok = wasmIo.writeTagsToWasmPath(state.wasi, state.filePath, tagData);
    if (ok) {
      state.lastCommittedPath = state.filePath;
      settleAfterSave(state);
    }
    return ok;
  }

  if (!state.fileData) return false;
  const result = wasmIo.writeTagsToWasm(state.wasi, state.fileData, tagData);
  if (result) {
    state.fileData = result;
    settleAfterSave(state);
    return true;
  }
  return false;
}

export function getBuffer(state: HandleState): Uint8Array {
  return state.fileData ?? new Uint8Array(0);
}

/** Null the source and snapshot; the class tracks the destroyed flag. */
export function destroy(state: HandleState): void {
  state.fileData = null;
  state.tagData = null;
}
