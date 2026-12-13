/**
 * Handle state and lifecycle for the live WASI FileHandle.
 *
 * The source of truth is the parsed TagLib file inside the module (the
 * `live` handle id). `tagData` is a read projection cache — generated from
 * TagLib accessors, never shipped back as write state. A write applies to the
 * live object immediately and invalidates the cache; the next read projects
 * the live state again.
 */

import type { WasiModule } from "./types.ts";
import { WasiExecutionError } from "./types.ts";
import type { SaveOptions } from "../../types/save-options.ts";
import { decodeMessagePack } from "../../msgpack/decoder.ts";
import { remapKeysFromTagLib } from "../../constants/properties.ts";
import type { AtomEditLog } from "../../taglib/mp4-atom-edits.ts";
import {
  AUDIO_KEYS,
  INTERNAL_KEYS,
  preserveEmptyValues,
  type StructuredChannel,
} from "./tag-keys.ts";
import {
  applyLiveDiff,
  detachLiveBacking,
  diffLiveHandles,
  openLiveBuffer,
  openLivePath,
  readLiveBuffer,
  readLiveState,
  saveLiveBacking,
  saveLiveFile,
} from "./live-io.ts";

/** The mutable handle state: live handle id + the read projection cache. */
export interface HandleState {
  wasi: WasiModule;
  /** The live TagLib file; 0 when nothing is loaded or after destroy. */
  live: number;
  filePath: string | null;
  tagData: Record<string, unknown> | null;
  /**
   * The read projection's text properties with their ORIGINAL key spellings
   * (before alias remapping). A merge write starts from these so an untouched
   * alias spelling (ORGANIZATION, UPC, "ALBUM ARTIST") round-trips as written.
   */
  rawProperties: Record<string, string[]> | null;
  /**
   * Byte length of a buffer-opened source, so a load failure reports the size
   * the caller passed (InvalidFormatError.bufferSize). Undefined in path mode.
   */
  sourceBytes?: number;
  /** The project cache predates the live object; refresh before the next read. */
  stale: boolean;
  /** Structured channels changed since load or the last successful save. */
  dirty: Set<StructuredChannel>;
  /** Exact MP4 atom edits the live write planner still has to apply. */
  atomEdits: AtomEditLog;
  /** FLAC ID3 strip flags requested since load, reflected in the read cache. */
  stripId3: { v1: boolean; v2: boolean } | undefined;
  /** A partial handle holds only the concatenated head+tail image. */
  partial: boolean;
  /** The path backing was detached into private bytes (save-as). */
  detached: boolean;
}

export function createHandleState(wasi: WasiModule): HandleState {
  return {
    wasi,
    live: 0,
    filePath: null,
    tagData: null,
    rawProperties: null,
    stale: true,
    dirty: new Set(),
    atomEdits: new Map(),
    stripId3: undefined,
    partial: false,
    detached: false,
  };
}

/** Drop the per-save write record after a successful save. */
function resetWriteState(state: HandleState): void {
  state.dirty.clear();
  state.atomEdits = new Map();
  state.stripId3 = undefined;
}

/**
 * Decode the live read projection into the cache shape the surface expects.
 *
 * Everything is built locally and committed only after the decode succeeds: a
 * throw (the native file was invalidated, the wire was malformed) must leave
 * the previous cache marked STALE so the next read retries, never exposing
 * half-updated data as fresh.
 */
function refresh(state: HandleState): void {
  if (state.live === 0) {
    state.stale = false;
    state.tagData = null;
    state.rawProperties = null;
    return;
  }
  const raw = decodeMessagePack<Record<string, unknown>>(
    readLiveState(state.wasi, state.live, state.sourceBytes),
  );
  const tagData = preserveEmptyValues(remapKeysFromTagLib(raw));
  const pendingStrip = state.stripId3;
  if (pendingStrip !== undefined) {
    const tags = tagData.id3Tags as { v1?: boolean; v2?: boolean } | undefined;
    if (tags !== undefined) {
      tagData.id3Tags = {
        v1: (tags.v1 ?? false) && !pendingStrip.v1,
        v2: (tags.v2 ?? false) && !pendingStrip.v2,
      };
    }
  }
  const properties: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (AUDIO_KEYS.has(key) || INTERNAL_KEYS.has(key)) continue;
    if (key.startsWith("----:")) continue;
    // Numeric mirrors share their raw partner's wire key; the raw string
    // (date/trackNumber) is authoritative for a write.
    if (key === "year" || key === "track") continue;
    if (value === undefined || value === null) continue;
    const texts = Array.isArray(value) ? value : [value];
    const strings = texts.filter(
      (entry): entry is string | number | boolean =>
        typeof entry === "string" ||
        typeof entry === "number" ||
        typeof entry === "boolean",
    );
    if (strings.length > 0) properties[key] = strings.map(String);
  }
  state.tagData = tagData;
  state.rawProperties = properties;
  state.stale = false;
}

export function ensureFresh(state: HandleState): Record<string, unknown> {
  if (state.stale || state.tagData === null) refresh(state);
  return state.tagData ?? {};
}

export function invalidate(state: HandleState): void {
  state.stale = true;
}

export function markDirty(
  state: HandleState,
  channel: StructuredChannel,
): void {
  state.dirty.add(channel);
  state.stale = true;
}

/** Close the current live handle (used by reload and destroy). */
function closeLive(state: HandleState): void {
  if (state.live !== 0) {
    state.wasi.tl_live_dispose(state.live);
    state.live = 0;
  }
}

/** Read + project a buffer source into a fresh live handle. */
export function loadBuffer(
  state: HandleState,
  buffer: Uint8Array,
  partial = false,
): void {
  closeLive(state);
  resetWriteState(state);
  state.filePath = null;
  state.partial = partial;
  state.detached = false;
  state.sourceBytes = buffer.length;
  state.live = openLiveBuffer(state.wasi, buffer);
  state.stale = true;
  refresh(state);
}

/** Read + project a path source into a fresh live handle. */
export function loadPath(state: HandleState, path: string): void {
  closeLive(state);
  resetWriteState(state);
  state.filePath = path;
  state.partial = false;
  state.detached = false;
  delete state.sourceBytes;
  state.live = openLivePath(state.wasi, path);
  state.stale = true;
  refresh(state);
}

export function isValid(state: HandleState): boolean {
  return state.live !== 0 && state.wasi.tl_live_is_valid(state.live) === 1;
}

export function isMp4(state: HandleState): boolean {
  return state.live !== 0 && state.wasi.tl_live_is_mp4(state.live) === 1;
}

/**
 * Follow native settlement after a failed save. TagLib may have written part
 * of the file before failing, and the live handle then drops its parsed file.
 * The JS projection and write records describe that dropped file, so they go
 * with it; a failure that left the file usable (an unreadable footer, where
 * nothing was written) keeps them so a retry can replay.
 */
function settleFailedSave(state: HandleState): void {
  if (state.live === 0) return;
  if (state.wasi.tl_live_is_valid(state.live) === 1) return;
  state.tagData = null;
  state.rawProperties = null;
  state.stale = true;
  resetWriteState(state);
}

/** Copy a path-backed source into private bytes (a save-as prerequisite). */
export function detachBacking(state: HandleState): void {
  detachLiveBacking(state.wasi, state.live);
  // The origin path stays the default destination; only the bytes moved.
  state.detached = true;
}

/**
 * The differences from another live handle to this one, as MessagePack.
 * `baseline` is the handle holding the state `this` was opened from.
 */
export function diffWith(state: HandleState, baseline: number): Uint8Array {
  if (state.live === 0) {
    throw new WasiExecutionError("Cannot diff a closed handle");
  }
  return diffLiveHandles(state.wasi, baseline, state.live);
}

/** Apply a diff produced by {@link diffWith}; the read cache goes stale. */
export function applyDiff(state: HandleState, changes: Uint8Array): void {
  if (state.live === 0) {
    throw new WasiExecutionError("Cannot apply a diff to a closed handle");
  }
  applyLiveDiff(state.wasi, state.live, changes);
  invalidate(state);
}

/**
 * Save into the private backing without publishing. Used by save-as after
 * detaching, so the source file is never saved first.
 */
export function saveDetached(
  state: HandleState,
  options?: SaveOptions,
): boolean {
  if (state.live === 0 || state.partial) return false;
  let saved: boolean;
  try {
    saved = saveLiveBacking(state.wasi, state.live, options);
  } catch (error) {
    settleFailedSave(state);
    throw error;
  }
  if (saved) {
    resetWriteState(state);
    refresh(state);
    return true;
  }
  settleFailedSave(state);
  return false;
}

export function save(state: HandleState, options?: SaveOptions): boolean {
  // A partial handle holds the sparse head+tail image, not the file.
  if (state.live === 0 || state.partial) return false;
  let saved: boolean;
  try {
    saved = saveLiveFile(
      state.wasi,
      state.live,
      options,
      state.filePath !== null,
    );
  } catch (error) {
    settleFailedSave(state);
    throw error;
  }
  if (saved) {
    resetWriteState(state);
    refresh(state);
    return true;
  }
  settleFailedSave(state);
  return false;
}

export function getBuffer(state: HandleState): Uint8Array {
  // Path mode keeps the bytes on disk, matching the previous contract: a
  // pre-save checksum must not copy the whole file out of the guest. A window
  // holds two regions with an opaque middle, never a complete file.
  if (
    state.live === 0 ||
    state.partial ||
    (state.filePath !== null && !state.detached)
  ) {
    return new Uint8Array(0);
  }
  return readLiveBuffer(state.wasi, state.live);
}

/** Null the source; the class tracks the destroyed flag. */
export function destroy(state: HandleState): void {
  closeLive(state);
  state.tagData = null;
  state.rawProperties = null;
  state.filePath = null;
  state.partial = false;
  state.detached = false;
  state.stale = true;
}
