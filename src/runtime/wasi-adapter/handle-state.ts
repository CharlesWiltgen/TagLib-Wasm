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
import type { RenderOutcome } from "../../wasm.ts";
import { decodeMessagePack } from "../../msgpack/decoder.ts";
import { remapKeysFromTagLib } from "../../constants/properties.ts";
import {
  AUDIO_KEYS,
  INTERNAL_KEYS,
  preserveEmptyValues,
  type StructuredChannel,
} from "./tag-keys.ts";
import {
  detachLiveBacking,
  openLiveBuffer,
  openLivePath,
  openLiveWindow,
  readLiveBuffer,
  readLiveBufferSize,
  readLiveState,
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
  /** The ratings channel changed since load or the last successful save. */
  ratingsDirty: boolean;
  /** A partial handle holds only its header/footer window stream. */
  partial: boolean;
  /** The path backing was copied into private memory (save flow); once adopted
   * after a save, `filePath` is cleared and the handle is buffer-backed.
   */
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
    ratingsDirty: false,
    partial: false,
    detached: false,
  };
}

/** Drop the per-save write record after a successful save. */
function resetWriteState(state: HandleState): void {
  state.ratingsDirty = false;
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
  if (channel === "ratings") state.ratingsDirty = true;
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
export function loadBuffer(state: HandleState, buffer: Uint8Array): void {
  closeLive(state);
  resetWriteState(state);
  state.filePath = null;
  state.partial = false;
  state.detached = false;
  state.sourceBytes = buffer.length;
  state.live = openLiveBuffer(state.wasi, buffer);
  state.stale = true;
  refresh(state);
}

/** Read + project a partial header/footer window over the real file length. */
export function loadPartial(
  state: HandleState,
  head: Uint8Array,
  tail: Uint8Array,
  totalSize: number,
): void {
  closeLive(state);
  resetWriteState(state);
  state.filePath = null;
  state.partial = true;
  state.detached = false;
  state.sourceBytes = head.length + tail.length;
  state.live = openLiveWindow(state.wasi, head, tail, totalSize);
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

/** Detach a path-backed handle into private bytes, closing the source stream. */
export function detachBacking(state: HandleState): void {
  if (state.live === 0) {
    throw new WasiExecutionError("No live file to detach");
  }
  detachLiveBacking(state.wasi, state.live);
  state.detached = true;
}

/**
 * After a detached path save the native object was reparsed in place by its
 * save. Keep it (never reload it) and classify the handle as buffer-backed so
 * edits made while the save was in flight survive.
 */
export function adoptDetached(state: HandleState): boolean {
  if (state.live === 0 || !state.detached) return false;
  state.filePath = null;
  return true;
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

/**
 * Drop the parsed file after a failed save: the native object is invalid and
 * the projection and write records describe it no longer.
 */
export function invalidateHandle(state: HandleState): void {
  if (state.live !== 0) state.wasi.tl_live_invalidate(state.live);
  settleFailedSave(state);
}

export function save(state: HandleState, options?: SaveOptions): RenderOutcome {
  // A partial handle holds only its windows, not the file.
  if (state.live === 0 || state.partial) {
    return { status: "failed", error: undefined };
  }
  let result: RenderOutcome;
  try {
    result = saveLiveFile(
      state.wasi,
      state.live,
      options,
      state.filePath !== null,
    );
  } catch (error) {
    settleFailedSave(state);
    return { status: "failed", error };
  }
  if (result.status === "saved") {
    resetWriteState(state);
    refresh(state);
    return result;
  }
  settleFailedSave(state);
  return result;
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

/** Native size of the extractable buffer, mirroring getBuffer's guards. */
export function getBufferSize(state: HandleState): number {
  if (
    state.live === 0 ||
    state.partial ||
    (state.filePath !== null && !state.detached)
  ) {
    return 0;
  }
  return readLiveBufferSize(state.wasi, state.live);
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
