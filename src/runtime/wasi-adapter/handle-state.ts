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
import {
  remapKeysFromTagLib,
  toTagLibKey,
} from "../../constants/properties.ts";
import { AUDIO_KEYS, INTERNAL_KEYS } from "./tag-keys.ts";
import {
  detachLiveBacking,
  openLiveBuffer,
  openLiveBufferLike,
  openLiveWindowLike,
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
  /** The read projection's wire properties with their original key spellings. */
  rawProperties: Record<string, string[]> | null;
  /**
   * Byte length of a buffer-opened source, so a load failure reports the size
   * the caller passed (InvalidFormatError.bufferSize). Undefined in path mode.
   */
  sourceBytes?: number;
  /** The project cache predates the live object; refresh before the next read. */
  stale: boolean;
  /** An edit since the last save changed the live object. */
  edited: boolean;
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
    edited: false,
    partial: false,
    detached: false,
  };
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
  state.tagData = remapKeysFromTagLib(raw);
  const properties: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (AUDIO_KEYS.has(key) || INTERNAL_KEYS.has(key)) continue;
    if (value === undefined || value === null) continue;
    const texts = Array.isArray(value) ? value : [value];
    const strings = texts.filter(
      (entry): entry is string | number | boolean =>
        typeof entry === "string" ||
        typeof entry === "number" ||
        typeof entry === "boolean",
    );
    // Keep an empty list: it is a native PropertyMap entry, and alias
    // precedence above the bindings decides whether it wins over a populated
    // alias spelling.
    Object.defineProperty(properties, toTagLibKey(key), {
      value: strings.map(String),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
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

/** The same after an edit, which a save then has to write. */
export function markEdited(state: HandleState): void {
  invalidate(state);
  state.edited = true;
}

/** Close the current live handle (used by reload and destroy). */
function closeLive(state: HandleState): void {
  state.edited = false;
  if (state.live !== 0) {
    state.wasi.tl_live_dispose(state.live);
    state.live = 0;
  }
}

/** Refresh the projection, releasing the native handle if decoding throws. */
function refreshOrRelease(state: HandleState): void {
  try {
    refresh(state);
  } catch (error) {
    closeLive(state);
    state.tagData = null;
    state.rawProperties = null;
    state.stale = true;
    throw error;
  }
}

/** Read + project a buffer source into a fresh live handle. */
export function loadBuffer(
  state: HandleState,
  buffer: Uint8Array,
  filenameHint?: string,
  likeLive?: number,
): void {
  // The class source may be this handle's own live object (a settle), so
  // open before closing the previous one.
  let next: number;
  try {
    next =
      likeLive === undefined
        ? openLiveBuffer(state.wasi, buffer, filenameHint)
        : openLiveBufferLike(state.wasi, buffer, likeLive);
  } finally {
    closeLive(state);
  }
  state.filePath = null;
  state.partial = false;
  state.detached = false;
  state.sourceBytes = buffer.length;
  state.live = next;
  state.stale = true;
  refreshOrRelease(state);
}

/** Read + project a partial header/footer window over the real file length. */
export function loadPartial(
  state: HandleState,
  head: Uint8Array,
  tail: Uint8Array,
  totalSize: number,
  filenameHint?: string,
  likeLive?: number,
): void {
  // As in loadBuffer: the class source may be this handle's own live object.
  let next: number;
  try {
    next =
      likeLive === undefined
        ? openLiveWindow(state.wasi, head, tail, totalSize, filenameHint)
        : openLiveWindowLike(state.wasi, head, tail, totalSize, likeLive);
  } finally {
    closeLive(state);
  }
  state.filePath = null;
  state.partial = true;
  state.detached = false;
  state.sourceBytes = head.length + tail.length;
  state.live = next;
  state.stale = true;
  refreshOrRelease(state);
}

/** Read + project a path source into a fresh live handle. */
export function loadPath(state: HandleState, path: string): void {
  closeLive(state);
  state.filePath = null;
  state.partial = false;
  state.detached = false;
  delete state.sourceBytes;
  state.live = openLivePath(state.wasi, path);
  state.stale = true;
  refreshOrRelease(state);
  state.filePath = path;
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
 * The JS projection describes that dropped file, so it goes with it; a failure
 * that left the file usable (an unreadable footer, where nothing was written)
 * keeps it so a retry can save.
 */
function settleFailedSave(state: HandleState): void {
  if (state.live === 0) return;
  if (state.wasi.tl_live_is_valid(state.live) === 1) return;
  state.tagData = null;
  state.rawProperties = null;
  state.stale = true;
}

/**
 * Drop the parsed file after a failed save: the native object is invalid and
 * the projection describes it no longer.
 */
export function invalidateHandle(state: HandleState): void {
  if (state.live !== 0) state.wasi.tl_live_invalidate(state.live);
  settleFailedSave(state);
}

export function save(state: HandleState, options?: SaveOptions): RenderOutcome {
  // A partial handle holds only its windows, not the file. A path-backed
  // handle must detach into private resident bytes first; the publisher is the
  // sole filesystem write authority, so a direct native save refuses here.
  if (
    state.live === 0 ||
    state.partial ||
    (state.filePath !== null && !state.detached)
  ) {
    return { status: "failed", error: undefined };
  }
  let result: RenderOutcome;
  try {
    result = saveLiveFile(
      state.wasi,
      state.live,
      options,
      state.filePath !== null,
      state.edited,
    );
  } catch (error) {
    settleFailedSave(state);
    return { status: "failed", error };
  }
  if (result.status === "saved") {
    // Native settlement is complete; decode the projection lazily on the next
    // read so a presentation-only decode cannot fail a successful save.
    invalidate(state);
    state.edited = false;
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
