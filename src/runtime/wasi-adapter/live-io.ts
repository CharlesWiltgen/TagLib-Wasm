/**
 * Low-level marshalling for the WASI live handle (`tl_live_*`).
 *
 * A handle is a number; scalar verbs cross as C strings and complex values as
 * MessagePack arguments. Nothing here stores metadata: each call reaches the
 * parsed TagLib file the handle owns.
 */

import { encodeTagData } from "../../msgpack/encoder.ts";
import { decodeMessagePack } from "../../msgpack/decoder.ts";
import type { RawId3v2Frame } from "../../wasm.ts";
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

export function readLiveState(wasi: WasiModule, handle: number): Uint8Array {
  using arena = new WasmArena(wasi);
  const outSize = arena.allocUint32();
  const ptr = wasi.tl_live_get_state(handle, outSize.ptr);
  if (ptr === 0) {
    throwForErrorCode(
      wasi.tl_get_last_error_code(),
      "read tags",
      " (live handle)",
    );
  }
  return copyOut(wasi, ptr, outSize.readUint32());
}

export function readLiveScalar(
  wasi: WasiModule,
  handle: number,
  field: string,
): string | undefined {
  using arena = new WasmArena(wasi);
  const fieldAlloc = arena.allocString(field);
  const ptr = wasi.tl_live_get_scalar(handle, fieldAlloc.ptr);
  if (ptr === 0) return undefined;
  const value = readCString(wasi, ptr) ?? "";
  wasi.free(ptr);
  return value;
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

export function writeLiveProperty(
  wasi: WasiModule,
  handle: number,
  key: string,
  value: string,
): boolean {
  using arena = new WasmArena(wasi);
  const keyAlloc = arena.allocString(key);
  const valueAlloc = arena.allocString(value);
  return (
    wasi.tl_live_set_property(
      handle,
      keyAlloc.ptr,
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

/** Save the live file in place; `pathMode` decides throw vs false on failure. */
export function saveLiveFile(
  wasi: WasiModule,
  handle: number,
  options: SaveOptions | undefined,
  pathMode: boolean,
): boolean {
  const version = options?.id3v2Version === 3 ? 3 : 4;
  const mode =
    options?.id3v1 === undefined ? 0 : ID3V1_SAVE_MODES[options.id3v1];
  const result = wasi.tl_live_save(
    handle,
    version,
    mode,
    options?.id3v2Version === undefined ? 0 : 1,
    options?.id3v1 === undefined ? 0 : 1,
  );
  {
    const ptr = wasi.tl_get_last_error();
    if (ptr) {
      const v = new Uint8Array(wasi.memory.buffer);
      let e = ptr;
      while (v[e]) e++;
      console.log(
        "live save err:",
        new TextDecoder().decode(v.subarray(ptr, e)),
      );
    }
  }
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

export function readLiveBuffer(wasi: WasiModule, handle: number): Uint8Array {
  using arena = new WasmArena(wasi);
  const outSize = arena.allocUint32();
  const ptr = wasi.tl_live_get_buffer(handle, outSize.ptr);
  if (ptr === 0) return new Uint8Array(0);
  return copyOut(wasi, ptr, outSize.readUint32());
}
