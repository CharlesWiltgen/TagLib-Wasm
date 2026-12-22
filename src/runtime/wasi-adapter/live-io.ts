/**
 * Low-level marshalling for the WASI live handle (`tl_live_*`).
 *
 * A handle is a number; scalar verbs cross as C strings and complex values as
 * MessagePack arguments. Nothing here stores metadata: each call reaches the
 * parsed TagLib file the handle owns.
 */

import { encodeStructuredWrite } from "../../msgpack/encoder.ts";
import { decodeMessagePack } from "../../msgpack/decoder.ts";
import type { RawId3v2Frame } from "../../wasm.ts";
import type { SaveOptions } from "../../types/save-options.ts";
import { ID3V1_SAVE_MODES, ID3V1_UPDATE } from "../../types/save-options.ts";
import type { RenderOutcome } from "../../wasm.ts";
import {
  FileOperationError,
  InvalidFormatError,
  MetadataError,
  UnsupportedFormatError,
} from "../../errors/classes.ts";
import { WasmArena } from "../wasi-memory.ts";
import { WasiExecutionError, type WasiModule } from "./types.ts";
import { throwForErrorCode } from "./wasm-io.ts";

// The C boundary's enum, mirrored (src/capi/core/taglib_core.h:19-28).
const TL_ERROR_UNSUPPORTED_FORMAT = -2;
const TL_ERROR_AMBIGUOUS_FORMAT = -8;
const TL_ERROR_SAVE_REFUSED = -9;

/** The native last-error message (a NUL-terminated string in Wasm memory). */
function lastErrorMessage(wasi: WasiModule): string {
  const ptr = wasi.tl_get_last_error();
  if (ptr === 0) return "";
  const view = new Uint8Array(wasi.memory.buffer);
  let end = ptr;
  while (end < view.length && view[end] !== 0) end++;
  return new TextDecoder().decode(view.subarray(ptr, end));
}

/**
 * Raise the typed error for a failed open. Content that is a valid file of
 * several formats carries the native selection's message, which names the
 * formats and the `{ name, data }` remedy (owner decision D1).
 */
function throwForOpenFailure(
  wasi: WasiModule,
  where: string,
  size?: number,
): never {
  const code = wasi.tl_get_last_error_code();
  if (code === TL_ERROR_AMBIGUOUS_FORMAT) {
    // InvalidFormatError appends the size itself.
    throw new InvalidFormatError(lastErrorMessage(wasi), size);
  }
  throwForErrorCode(code, "open audio file", where, size);
}

function copyOut(wasi: WasiModule, ptr: number, size: number): Uint8Array {
  try {
    const view = new Uint8Array(wasi.memory.buffer);
    return new Uint8Array(view.subarray(ptr, ptr + size));
  } finally {
    wasi.free(ptr);
  }
}

export function openLiveBuffer(
  wasi: WasiModule,
  buffer: Uint8Array,
  filenameHint?: string,
): number {
  using arena = new WasmArena(wasi);
  const input = arena.allocBuffer(buffer);
  const name = filenameHint ? arena.allocString(filenameHint) : undefined;
  const handle = wasi.tl_live_open_buffer(
    input.ptr,
    input.size,
    name?.ptr ?? 0,
  );
  if (handle === 0) {
    throwForOpenFailure(
      wasi,
      `. Buffer size: ${buffer.length} bytes`,
      buffer.length,
    );
  }
  return handle;
}

/**
 * Parse complete bytes with the class of the established live handle `like`
 * instead of running selection (a partial save's replay, slice 1b).
 */
export function openLiveBufferLike(
  wasi: WasiModule,
  buffer: Uint8Array,
  like: number,
): number {
  using arena = new WasmArena(wasi);
  const input = arena.allocBuffer(buffer);
  const handle = wasi.tl_live_open_buffer_like(input.ptr, input.size, like);
  if (handle === 0) {
    throwForOpenFailure(
      wasi,
      `. Buffer size: ${buffer.length} bytes`,
      buffer.length,
    );
  }
  return handle;
}

/** openLiveWindow with the class of the established live handle `like`. */
export function openLiveWindowLike(
  wasi: WasiModule,
  head: Uint8Array,
  tail: Uint8Array,
  totalSize: number,
  like: number,
): number {
  using arena = new WasmArena(wasi);
  const headAlloc = arena.allocBuffer(head);
  const tailAlloc = arena.allocBuffer(tail);
  const handle = wasi.tl_live_open_window_like(
    headAlloc.ptr,
    headAlloc.size,
    tailAlloc.ptr,
    tailAlloc.size,
    totalSize,
    like,
  );
  if (handle === 0) {
    throwForOpenFailure(wasi, `. File size: ${totalSize} bytes`, totalSize);
  }
  return handle;
}

/** Parse a partial window: head at 0, tail at its real end offsets. */
export function openLiveWindow(
  wasi: WasiModule,
  head: Uint8Array,
  tail: Uint8Array,
  totalSize: number,
  filenameHint?: string,
): number {
  using arena = new WasmArena(wasi);
  const headAlloc = arena.allocBuffer(head);
  const tailAlloc = arena.allocBuffer(tail);
  const name = filenameHint ? arena.allocString(filenameHint) : undefined;
  const handle = wasi.tl_live_open_window(
    headAlloc.ptr,
    headAlloc.size,
    tailAlloc.ptr,
    tailAlloc.size,
    totalSize,
    name?.ptr ?? 0,
  );
  if (handle === 0) {
    throwForOpenFailure(wasi, `. File size: ${totalSize} bytes`, totalSize);
  }
  return handle;
}

/** Copy a path-backed handle's bytes into private memory (closes the stream). */
export function detachLiveBacking(wasi: WasiModule, handle: number): void {
  if (wasi.tl_live_detach(handle) !== 0) {
    throw new FileOperationError(
      "write",
      "Failed to detach the path-backed live file (live handle)",
    );
  }
}

export function openLivePath(wasi: WasiModule, path: string): number {
  using arena = new WasmArena(wasi);
  const pathAlloc = arena.allocString(path);
  const handle = wasi.tl_live_open_path(pathAlloc.ptr);
  if (handle === 0) {
    throwForOpenFailure(wasi, `. Path: ${path}`);
  }
  return handle;
}

export function readLiveState(
  wasi: WasiModule,
  handle: number,
  bufferSize?: number,
): Uint8Array {
  using arena = new WasmArena(wasi);
  const outSize = arena.allocUint32();
  const ptr = wasi.tl_live_get_state(handle, outSize.ptr);
  if (ptr === 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "read tags",
      " (live handle)",
      bufferSize,
    );
  }
  return copyOut(wasi, ptr, outSize.readUint32());
}

/**
 * Apply one structured channel or write-directive map to the live handle.
 * Property writes go through `setLiveProperties` (the plain PropertyMap
 * patch); this decoder never interprets property fields.
 */
export function applyLiveStructuredWrite(
  wasi: WasiModule,
  handle: number,
  data: Record<string, unknown>,
): boolean {
  const bytes = encodeStructuredWrite(data);
  using arena = new WasmArena(wasi);
  const payload = arena.allocBuffer(bytes);
  const result = wasi.tl_live_apply_write(handle, payload.ptr, payload.size);
  if (result !== 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "write tags",
      " (live handle)",
    );
  }
  return true;
}

/**
 * Replace the live file's pictures. Returns whether that changed anything
 * (taglib-mfmy.80).
 */
export function setLivePictures(
  wasi: WasiModule,
  handle: number,
  pictures: unknown[],
): boolean {
  const bytes = encodeStructuredWrite({ pictures });
  using arena = new WasmArena(wasi);
  const payload = arena.allocBuffer(bytes);
  const result = wasi.tl_live_set_pictures(handle, payload.ptr, payload.size);
  if (result < 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "write pictures",
      " (live handle)",
    );
  }
  return result === 0;
}

/**
 * Apply a property patch to the live file: the bytes runPropertyEdit builds.
 * Canonical keys with values replace the field, empty lists remove it, and the
 * native side applies only these keys, tag by tag
 * (src/capi/taglib_property_patch.h). Returns the encoded outcome.
 */
export function setLiveProperties(
  wasi: WasiModule,
  handle: number,
  bytes: Uint8Array,
): Uint8Array {
  using arena = new WasmArena(wasi);
  const payload = arena.allocBuffer(bytes);
  const outSize = arena.allocUint32();
  const ptr = wasi.tl_live_set_properties(
    handle,
    payload.ptr,
    payload.size,
    outSize.ptr,
  );
  if (ptr === 0) {
    // The same error the Emscripten binding raises for a dead handle
    // (build/taglib_embind.cpp throw_invalid_live_handle). Until one typed
    // error covers every live operation (taglib-mfmy.27), only property
    // writes report it.
    if (wasi.tl_live_is_valid(handle) !== 1) {
      throw new Error("The live file handle is no longer valid");
    }
    throw new MetadataError(
      "write",
      `Property write rejected: ${lastErrorMessage(wasi)} (WASI live handle)`,
    );
  }
  return copyOut(wasi, ptr, outSize.readUint32());
}

export function readLiveId3v2Frames(
  wasi: WasiModule,
  handle: number,
  id: string,
): RawId3v2Frame[] {
  using arena = new WasmArena(wasi);
  const idAlloc = arena.allocString(id);
  const outSize = arena.allocUint32();
  const ptr = wasi.tl_live_get_id3v2_frames(handle, idAlloc.ptr, outSize.ptr);
  if (ptr === 0) {
    const code = wasi.tl_get_last_error_code();
    if (code === TL_ERROR_UNSUPPORTED_FORMAT) {
      throw new UnsupportedFormatError("non-MP3", ["MP3"], {
        operation: "readId3v2Frames",
      });
    }
    throwForErrorCode(code, "read ID3v2 frames", " (live handle)");
  }
  return decodeMessagePack<RawId3v2Frame[]>(
    copyOut(wasi, ptr, outSize.readUint32()),
  );
}

export function liveHolds(
  wasi: WasiModule,
  handle: number,
  what: string,
): boolean {
  using arena = new WasmArena(wasi);
  const result = wasi.tl_live_holds(handle, arena.allocString(what).ptr);
  if (result < 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "read tags",
      " (live handle)",
    );
  }
  return result === 1;
}

export function stripLiveId3Tags(
  wasi: WasiModule,
  handle: number,
  opts: { v1: boolean; v2: boolean },
): void {
  if (wasi.tl_live_strip_id3(handle, opts.v1 ? 1 : 0, opts.v2 ? 1 : 0) !== 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "strip ID3 tags",
      " (live handle)",
    );
  }
}

/** The ID3 save controls as the boundary's argument tuple. */
function saveArgs(
  options: SaveOptions | undefined,
  edited: boolean,
): [number, number] {
  return [
    // 0 leaves the ID3v2 tag as it is.
    options?.id3v2Version ?? (edited ? 4 : 0),
    options?.id3v1 === undefined
      ? ID3V1_UPDATE
      : ID3V1_SAVE_MODES[options.id3v1],
  ];
}

/** Save the live file in place; `pathMode` throws on a generic failure. */
export function saveLiveFile(
  wasi: WasiModule,
  handle: number,
  options: SaveOptions | undefined,
  pathMode: boolean,
  edited: boolean,
): RenderOutcome {
  const result = wasi.tl_live_save(handle, ...saveArgs(options, edited));
  if (result === 0) return { status: "saved" };
  // A pre-write refusal leaves the native handle valid, on buffer and path
  // saves alike, and carries its reason.
  if (result === TL_ERROR_SAVE_REFUSED) {
    return { status: "refused", message: lastErrorMessage(wasi) };
  }
  if (pathMode) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "write tags",
      " (live handle)",
    );
  }
  return { status: "failed", error: undefined };
}

/** Native buffer size query: no extraction to inspect the rendered bytes. */
export function readLiveBufferSize(wasi: WasiModule, handle: number): number {
  return wasi.tl_live_buffer_size(handle);
}

export function readLiveBuffer(wasi: WasiModule, handle: number): Uint8Array {
  // A borrowed native view, never a second guest allocation. Copy it directly
  // into JS-owned storage before any mutation of the handle can invalidate it.
  const ptr = wasi.tl_live_buffer_ptr(handle);
  if (ptr === 0) {
    // A buffer-backed handle's view cannot be empty on success: the C side
    // reports a genuine failure (empty vector, bad handle) here. Turning that
    // into an empty array would let a caller publish zero bytes and truncate
    // an existing destination. Path-backed handles never reach this call —
    // their empty sentinel is returned by handle-state's getBuffer.
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "read file bytes",
      " (live handle)",
    );
  }
  const size = wasi.tl_live_buffer_size(handle);
  return new Uint8Array(new Uint8Array(wasi.memory.buffer, ptr, size));
}
