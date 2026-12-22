/**
 * @fileoverview Shared helpers for WASI host tests and benchmarks.
 */

import { statSync, writeFileSync } from "node:fs";
import { WasmArena, type WasmExports } from "../src/runtime/wasi-memory.ts";
import { remapKeysFromTagLib } from "../src/constants/properties.ts";
import { decodeMessagePack } from "../src/msgpack/decoder.ts";
import type { WasiModule } from "../src/runtime/wasi-adapter/types.ts";
import { nativeError } from "../src/runtime/native-error.ts";
import type { ExtendedTag } from "../src/types.ts";
import { encodeMessagePack } from "../src/msgpack/encoder.ts";
import { toNativePropertyPatch } from "../src/taglib/property-merge.ts";
import { normalizeTagInput } from "../src/utils/tag-mapping.ts";

export const FORMAT_FILES: Record<string, { virtual: string; real: string }> = {
  FLAC: {
    virtual: "/test/flac/kiss-snippet.flac",
    real: "flac/kiss-snippet.flac",
  },
  MP3: {
    virtual: "/test/mp3/kiss-snippet.mp3",
    real: "mp3/kiss-snippet.mp3",
  },
  WAV: {
    virtual: "/test/wav/kiss-snippet.wav",
    real: "wav/kiss-snippet.wav",
  },
  M4A: {
    virtual: "/test/mp4/kiss-snippet.m4a",
    real: "mp4/kiss-snippet.m4a",
  },
  OGG: {
    virtual: "/test/ogg/kiss-snippet.ogg",
    real: "ogg/kiss-snippet.ogg",
  },
  OPUS: {
    virtual: "/test/opus/kiss-snippet.opus",
    real: "opus/kiss-snippet.opus",
  },
  MP4: {
    virtual: "/test/mp4/kiss-snippet.mp4",
    real: "mp4/kiss-snippet.mp4",
  },
  OGA: {
    virtual: "/test/oga/kiss-snippet.oga",
    real: "oga/kiss-snippet.oga",
  },
  WV: {
    virtual: "/test/wv/kiss-snippet.wv",
    real: "wv/kiss-snippet.wv",
  },
  TTA: {
    virtual: "/test/tta/kiss-snippet.tta",
    real: "tta/kiss-snippet.tta",
  },
  WMA: {
    virtual: "/test/wma/kiss-snippet.wma",
    real: "wma/kiss-snippet.wma",
  },
  MKA: {
    virtual: "/test/matroska/kiss-snippet.mka",
    real: "matroska/kiss-snippet.mka",
  },
  MKV: {
    virtual: "/test/matroska/kiss-snippet.mkv",
    real: "matroska/kiss-snippet.mkv",
  },
  WEBM: {
    virtual: "/test/matroska/kiss-snippet.webm",
    real: "matroska/kiss-snippet.webm",
  },
};

export function fileExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Read the live handle's MessagePack projection for ABI-level tests. */
function readLiveState(wasi: WasiModule, handle: number): Uint8Array {
  using arena = new WasmArena(wasi);
  const outSizePtr = arena.allocUint32();
  const resultPtr = wasi.tl_live_get_state(handle, outSizePtr.ptr);
  if (resultPtr === 0) {
    throw lastError(wasi);
  }
  const outSize = outSizePtr.readUint32();
  const u8 = new Uint8Array(wasi.memory.buffer);
  const result = new Uint8Array(u8.slice(resultPtr, resultPtr + outSize));
  wasi.free(resultPtr);
  return result;
}

function readCString(memory: WebAssembly.Memory, ptr: number): string {
  if (!ptr) return "";
  const u8 = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < u8.length && u8[end] !== 0) end++;
  return new TextDecoder().decode(u8.slice(ptr, end));
}

function lastError(wasi: WasiModule): Error {
  return nativeError(
    wasi.tl_get_last_error_code(),
    readCString(wasi.memory, wasi.tl_get_last_error()),
  );
}

export function readTagsFromWasm(
  wasi: WasiModule,
  buffer: Uint8Array,
): Uint8Array {
  using arena = new WasmArena(wasi);
  const inputBuf = arena.allocBuffer(buffer);
  const handle = wasi.tl_live_open_buffer(inputBuf.ptr, inputBuf.size, 0);
  if (handle === 0) {
    throw lastError(wasi);
  }
  try {
    return readLiveState(wasi, handle);
  } finally {
    wasi.tl_live_dispose(handle);
  }
}

export function readTagsViaPath(
  wasi: WasiModule,
  virtualPath: string,
): Record<string, unknown> {
  using arena = new WasmArena(wasi);
  const pathAlloc = arena.allocString(virtualPath);
  const handle = wasi.tl_live_open_path(pathAlloc.ptr);
  if (handle === 0) {
    const errMsg = lastError(wasi).message;
    throw new Error(`tl_live_open_path failed for ${virtualPath}: ${errMsg}`);
  }
  try {
    return remapKeysFromTagLib(
      decodeMessagePack<Record<string, unknown>>(readLiveState(wasi, handle)),
    );
  } finally {
    wasi.tl_live_dispose(handle);
  }
}

export function readTagsViaBuffer(
  wasi: WasiModule,
  fileData: Uint8Array,
): Record<string, unknown> {
  using arena = new WasmArena(wasi);
  const inputBuf = arena.allocBuffer(fileData);
  const handle = wasi.tl_live_open_buffer(inputBuf.ptr, inputBuf.size, 0);
  if (handle === 0) {
    const errMsg = lastError(wasi).message;
    throw new Error(`tl_live_open_buffer (buffer) failed: ${errMsg}`);
  }
  try {
    return remapKeysFromTagLib(
      decodeMessagePack<Record<string, unknown>>(readLiveState(wasi, handle)),
    );
  } finally {
    wasi.tl_live_dispose(handle);
  }
}

/** Apply the tag map and save through the live handle path exports. */
export function writeTagsWasi(
  wasi: WasiModule,
  virtualPath: string,
  tags: ExtendedTag,
): void {
  using arena = new WasmArena(wasi);
  const pathAlloc = arena.allocString(virtualPath);
  const handle = wasi.tl_live_open_path(pathAlloc.ptr);
  if (handle === 0) {
    const errMsg = lastError(wasi).message;
    throw new Error(`tl_live_open_path failed for ${virtualPath}: ${errMsg}`);
  }
  try {
    const tagBytes = encodeMessagePack(
      toNativePropertyPatch(normalizeTagInput(tags)),
    );
    const tagBuf = arena.allocBuffer(tagBytes);
    const outSize = arena.allocUint32();
    if (
      wasi.tl_live_set_properties(
        handle,
        tagBuf.ptr,
        tagBuf.size,
        outSize.ptr,
      ) === 0
    ) {
      const errMsg = lastError(wasi).message;
      throw new Error(
        `tl_live_set_properties failed for ${virtualPath}: ${errMsg}`,
      );
    }
    // Path-backed live handles save into private bytes after detach; publish
    // the rendered bytes back to the virtual path the way the adapter does.
    if (wasi.tl_live_detach(handle) !== 0) {
      const errMsg = lastError(wasi).message;
      throw new Error(`tl_live_detach failed for ${virtualPath}: ${errMsg}`);
    }
    if (wasi.tl_live_save(handle, 4, 0) !== 0) {
      const errMsg = lastError(wasi).message;
      throw new Error(`tl_live_save failed for ${virtualPath}: ${errMsg}`);
    }
    const bufPtr = wasi.tl_live_buffer_ptr(handle);
    if (bufPtr === 0) {
      const errMsg = lastError(wasi).message;
      throw new Error(
        `tl_live_buffer_ptr failed for ${virtualPath}: ${errMsg}`,
      );
    }
    const size = wasi.tl_live_buffer_size(handle);
    const bytes = new Uint8Array(wasi.memory.buffer).slice(
      bufPtr,
      bufPtr + size,
    );
    const hostPath = wasi.hostPathFor(virtualPath);
    if (hostPath === undefined) {
      throw new Error(`writeTagsWasi: no host path for ${virtualPath}`);
    }
    writeFileSync(hostPath, bytes);
  } finally {
    wasi.tl_live_dispose(handle);
  }
}
