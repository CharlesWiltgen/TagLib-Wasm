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
  fromTagLibKey,
  remapKeysFromTagLib,
  toTagLibKey,
} from "../../constants/properties.ts";
import {
  type AliasRecord,
  collectAliasSpellings,
  settleAliasSpellings,
  withAliasSpellings,
} from "./alias-spellings.ts";
import { clearMP4FreeformDirty, clearMp4ItemValues } from "./mp4-items.ts";
import { isMP4 } from "./audio-properties.ts";
import type { AtomEditLog } from "../../taglib/mp4-atom-edits.ts";
import {
  preserveEmptyValues,
  type StructuredChannel,
  withoutCleanChannels,
} from "./tag-keys.ts";
import * as wasmIo from "./wasm-io.ts";

/** The mutable handle state: source bytes/path + the tag-data snapshot. */
export interface HandleState {
  wasi: WasiModule;
  fileData: Uint8Array | null;
  filePath: string | null;
  tagData: Record<string, unknown> | null;
  /** Structured channels changed since load or the last successful save. */
  dirty: Set<StructuredChannel>;
  /** Fields the file holds under alias spellings, as read (taglib-ry0r). */
  aliases: Map<string, AliasRecord>;
  /** Fields written through setProperties/setProperty since load or save. */
  editedFields: Set<string>;
  /** Pending MP4 atom edits, replayed by C++ as the last save mutation. */
  atomEdits: AtomEditLog;
  /** The written property value per field (null = cleared), for rebuilds. */
  writtenFields: Map<string, readonly string[] | null>;
  /** Fields whose last write was a typed `tag()` setter or the comment. */
  typedFields: Set<string>;
}

export function createHandleState(wasi: WasiModule): HandleState {
  return {
    wasi,
    fileData: null,
    filePath: null,
    tagData: null,
    dirty: new Set(),
    aliases: new Map(),
    editedFields: new Set(),
    atomEdits: new Map(),
    writtenFields: new Map(),
    typedFields: new Set(),
  };
}

/** Record the fields a property write names, under any spelling. */
export function markFieldsEdited(
  state: HandleState,
  wireKeys: Iterable<string>,
): void {
  for (const key of wireKeys) state.editedFields.add(fromTagLibKey(key));
}

/** Decode a read into the snapshot, recording alias spellings before remap. */
function loadSnapshot(state: HandleState, bytes: Uint8Array): void {
  const raw = decodeMessagePack<Record<string, unknown>>(bytes);
  const snapshot = preserveEmptyValues(remapKeysFromTagLib(raw));
  state.aliases = collectAliasSpellings(raw, snapshot, toTagLibKey);
  state.editedFields.clear();
  state.atomEdits = new Map();
  state.writtenFields.clear();
  state.typedFields.clear();
  state.tagData = snapshot;
}

export function markDirty(
  state: HandleState,
  channel: StructuredChannel,
): void {
  state.dirty.add(channel);
}

/** Forget what a successful save wrote: dirty marks and staged raw frames. */
function settleAfterSave(state: HandleState): void {
  const mp4 = isMP4(state.tagData, state.fileData);
  state.dirty.clear();
  if (mp4) {
    // ADR-010 decision 9: a successful MP4 save clears the log and reloads the
    // snapshot from what was written. The reload is UNCONDITIONAL: the cached
    // snapshot is what the next save ships, and the ratings channel is not a
    // "written field" — an edit-only reload reverted a rating on the next save
    // (N2).
    state.atomEdits = new Map();
    state.writtenFields.clear();
    state.typedFields.clear();
    if (state.filePath !== null) {
      loadSnapshot(
        state,
        wasmIo.readTagsFromWasmPath(state.wasi, state.filePath),
      );
    } else if (state.fileData !== null) {
      loadSnapshot(state, wasmIo.readTagsFromWasm(state.wasi, state.fileData));
    }
    return;
  }
  if (state.tagData) {
    settleAliasSpellings(state.tagData, state.aliases, state.editedFields);
  }
  const settled = {
    ...clearMP4FreeformDirty(clearMp4ItemValues(state.tagData)),
  };
  delete settled.id3v2Frames;
  state.tagData = settled;
}

/** Read + decode + normalize a buffer source into the snapshot. */
export function loadBuffer(state: HandleState, buffer: Uint8Array): void {
  state.fileData = buffer;
  state.dirty.clear();
  loadSnapshot(state, wasmIo.readTagsFromWasm(state.wasi, buffer));
}

/** Read + decode + normalize a path source into the snapshot. */
export function loadPath(state: HandleState, path: string): void {
  state.filePath = path;
  state.dirty.clear();
  loadSnapshot(state, wasmIo.readTagsFromWasmPath(state.wasi, path));
}

export function isValid(state: HandleState): boolean {
  return (
    (state.fileData !== null && state.fileData.length > 0) ||
    (state.filePath !== null && state.tagData !== null)
  );
}

/** Write the snapshot back; path mode writes in place, buffer mode returns
 * the new bytes (stored back into state.fileData on success). */
export function save(state: HandleState, options?: SaveOptions): boolean {
  if (!state.tagData) return false;

  // Save options are one-shot write directives: ride a copy so they cannot
  // leak into the next save. No set fields means the historical save path.
  const directives = options ? id3SaveDirectives(options) : {};
  const tagData: Record<string, unknown> = {
    ...withoutCleanChannels(
      withAliasSpellings(state.tagData, state.aliases, state.editedFields),
      state.dirty,
    ),
    ...directives,
  };
  if (isMP4(state.tagData, state.fileData) && state.atomEdits.size > 0) {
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
    if (ok) settleAfterSave(state);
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
