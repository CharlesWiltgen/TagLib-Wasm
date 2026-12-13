/**
 * Low-level marshalling for the WASI live handle (`tl_live_*`).
 *
 * A handle is a number; scalar verbs cross as C strings and complex values as
 * MessagePack arguments. Nothing here stores metadata: each call reaches the
 * parsed TagLib file the handle owns.
 */

import { encodeTagData } from "../../msgpack/encoder.ts";
import { decodeMessagePack } from "../../msgpack/decoder.ts";
import type { RawId3v2Frame, WindowBytes } from "../../wasm.ts";
import type { SaveOptions } from "../../types/save-options.ts";
import { ID3V1_SAVE_MODES } from "../../types/save-options.ts";
import { UnsupportedFormatError } from "../../errors/classes.ts";
import { WasmArena } from "../wasi-memory.ts";
import type { WasiModule } from "./types.ts";
import { throwForErrorCode } from "./wasm-io.ts";

const decoder = new TextDecoder();

// The C boundary's enum, mirrored (src/capi/core/taglib_core.h:19-27).
const TL_ERROR_UNSUPPORTED_FORMAT = -2;

function readCString(wasi: WasiModule, ptr: number): string | undefined {
  if (ptr === 0) return undefined;
  const view = new Uint8Array(wasi.memory.buffer);
  let end = ptr;
  while (end < view.length && view[end] !== 0) end++;
  return decoder.decode(view.subarray(ptr, end));
}

function copyOut(wasi: WasiModule, ptr: number, size: number): Uint8Array {
  const view = new Uint8Array(wasi.memory.buffer);
  const bytes = new Uint8Array(view.subarray(ptr, ptr + size));
  wasi.free(ptr);
  return bytes;
}

export function openLiveBuffer(wasi: WasiModule, buffer: Uint8Array): number {
  using arena = new WasmArena(wasi);
  const input = arena.allocBuffer(buffer);
  const handle = wasi.tl_live_open_buffer(input.ptr, input.size);
  if (handle === 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "open audio file",
      `. Buffer size: ${buffer.length} bytes`,
      buffer.length,
    );
  }
  return handle;
}

/** Open a partial handle: the editable windows around an opaque gap. */
export function openLiveWindow(
  wasi: WasiModule,
  head: Uint8Array,
  tail: Uint8Array,
  gapSize: number,
): number {
  using arena = new WasmArena(wasi);
  const headAlloc = arena.allocBuffer(head);
  const tailAlloc = arena.allocBuffer(tail);
  const handle = wasi.tl_live_open_window(
    headAlloc.ptr,
    headAlloc.size,
    tailAlloc.ptr,
    tailAlloc.size,
    gapSize,
  );
  if (handle === 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "open audio file",
      `. Window: ${head.length}+${gapSize}+${tail.length} bytes`,
      head.length + tail.length,
    );
  }
  return handle;
}

/** Copy a path-backed backing into private bytes (save-as prerequisite). */
export function detachLiveBacking(wasi: WasiModule, handle: number): void {
  if (wasi.tl_live_detach(handle) !== 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "read",
      " (detach the live backing)",
    );
  }
}

export function openLivePath(wasi: WasiModule, path: string): number {
  using arena = new WasmArena(wasi);
  const pathAlloc = arena.allocString(path);
  const handle = wasi.tl_live_open_path(pathAlloc.ptr);
  if (handle === 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "open audio file",
      `. Path: ${path}`,
    );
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

export function writeLiveScalar(
  wasi: WasiModule,
  handle: number,
  field: string,
  value: string,
): boolean {
  using arena = new WasmArena(wasi);
  const fieldAlloc = arena.allocString(field);
  const valueAlloc = arena.allocString(value);
  return (
    wasi.tl_live_set_scalar(
      handle,
      fieldAlloc.ptr,
      valueAlloc.ptr,
      valueAlloc.size - 1,
    ) === 0
  );
}

/**
 * Apply one write map to the live handle. The map carries the operation's
 * value only (property fields, a structured channel or a write directive);
 * `encodeTagData` supplies the camel→wire and lyrics→LYRICS rules.
 */
export function applyLiveWrite(
  wasi: WasiModule,
  handle: number,
  data: Record<string, unknown>,
): void {
  const bytes = encodeTagData(data);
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
}

/** Apply an explicit PropertyMap (including an empty map = clear all). */
export function setLiveProperties(
  wasi: WasiModule,
  handle: number,
  map: Record<string, string[]>,
): void {
  const bytes = encodeTagData(map);
  using arena = new WasmArena(wasi);
  const payload = arena.allocBuffer(bytes);
  if (wasi.tl_live_set_properties(handle, payload.ptr, payload.size) !== 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "write tags",
      " (live handle)",
    );
  }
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
): [number, number, number, number] {
  return [
    options?.id3v2Version === 3 ? 3 : 4,
    options?.id3v1 === undefined ? 0 : ID3V1_SAVE_MODES[options.id3v1],
    options?.id3v2Version === undefined ? 0 : 1,
    options?.id3v1 === undefined ? 0 : 1,
  ];
}

/** Save the live file in place; `pathMode` decides throw vs false on failure. */
export function saveLiveFile(
  wasi: WasiModule,
  handle: number,
  options: SaveOptions | undefined,
  pathMode: boolean,
): boolean {
  const result = wasi.tl_live_save(handle, ...saveArgs(options));
  if (result === 0) return true;
  if (pathMode) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "write tags",
      " (live handle)",
    );
  }
  return false;
}

/** Save into the private backing without publishing to the origin path. */
export function saveLiveBacking(
  wasi: WasiModule,
  handle: number,
  options: SaveOptions | undefined,
): boolean {
  const result = wasi.tl_live_save_detached(handle, ...saveArgs(options));
  if (result === 0) return true;
  throwForErrorCode(
    wasi.tl_get_last_error_code(),
    "write tags",
    " (live handle backing)",
  );
  return false;
}

/** The saved window regions; the opaque gap is an invariant length. */
export function readLiveWindow(wasi: WasiModule, handle: number): WindowBytes {
  using arena = new WasmArena(wasi);
  const headLen = arena.allocUint32();
  const tailLen = arena.allocUint32();
  const gapSize = arena.allocUint32();
  const ptr = wasi.tl_live_get_window(
    handle,
    headLen.ptr,
    tailLen.ptr,
    gapSize.ptr,
  );
  if (ptr === 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "read file bytes",
      " (live window)",
    );
  }
  const headBytes = headLen.readUint32();
  const tailBytes = tailLen.readUint32();
  const view = new Uint8Array(wasi.memory.buffer);
  const head = new Uint8Array(view.subarray(ptr, ptr + headBytes));
  const tail = new Uint8Array(
    view.subarray(ptr + headBytes, ptr + headBytes + tailBytes),
  );
  wasi.free(ptr);
  return { head, tail, gapSize: gapSize.readUint32() };
}

export function readLiveBuffer(wasi: WasiModule, handle: number): Uint8Array {
  using arena = new WasmArena(wasi);
  const outSize = arena.allocUint32();
  const ptr = wasi.tl_live_get_buffer(handle, outSize.ptr);
  if (ptr === 0) {
    // A buffer-backed handle's extraction cannot be empty on success: the C
    // side reports a genuine failure (allocation, empty vector) here. Turning
    // that into an empty array let saveViaFreshHandle write zero bytes and
    // truncate an existing destination. Path-backed handles never reach this
    // call — their empty sentinel is returned by handle-state's getBuffer.
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "read file bytes",
      " (live handle)",
    );
  }
  return copyOut(wasi, ptr, outSize.readUint32());
}
