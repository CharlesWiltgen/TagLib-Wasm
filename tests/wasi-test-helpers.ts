/**
 * @fileoverview Shared helpers for WASI host tests and benchmarks.
 */

import { statSync } from "node:fs";
import { WasmArena, type WasmExports } from "../src/runtime/wasi-memory.ts";
import { decodeTagData } from "../src/msgpack/decoder.ts";
import { encodeTagData } from "../src/msgpack/encoder.ts";
import { fromTagLibKey, toTagLibKey } from "../src/constants/properties.ts";
import type { WasiModule } from "../src/runtime/wasi-adapter/types.ts";
import type { ExtendedTag } from "../src/types.ts";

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

function readCString(memory: WebAssembly.Memory, ptr: number): string {
  if (!ptr) return "";
  const u8 = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < u8.length && u8[end] !== 0) end++;
  return new TextDecoder().decode(u8.slice(ptr, end));
}

export function readTagsViaPath(
  wasi: WasiModule,
  virtualPath: string,
): ReturnType<typeof decodeTagData> {
  using arena = new WasmArena(wasi);
  const pathAlloc = arena.allocString(virtualPath);
  const outSizePtr = arena.allocUint32();

  const resultPtr = wasi.tl_read_tags(pathAlloc.ptr, 0, 0, outSizePtr.ptr);
  if (resultPtr === 0) {
    const errPtr = wasi.tl_get_last_error();
    const errMsg = readCString(wasi.memory, errPtr);
    throw new Error(`tl_read_tags failed for ${virtualPath}: ${errMsg}`);
  }

  const outSize = outSizePtr.readUint32();
  const u8 = new Uint8Array(wasi.memory.buffer);
  return decodeTagData(
    new Uint8Array(u8.slice(resultPtr, resultPtr + outSize)),
  );
}

export function readTagsViaBuffer(
  wasi: WasiModule,
  fileData: Uint8Array,
): ReturnType<typeof decodeTagData> {
  using arena = new WasmArena(wasi);
  const inputBuf = arena.allocBuffer(fileData);
  const outSizePtr = arena.allocUint32();

  const resultPtr = wasi.tl_read_tags(
    0,
    inputBuf.ptr,
    inputBuf.size,
    outSizePtr.ptr,
  );
  if (resultPtr === 0) {
    const errPtr = wasi.tl_get_last_error();
    const errMsg = readCString(wasi.memory, errPtr);
    throw new Error(`tl_read_tags (buffer) failed: ${errMsg}`);
  }

  const outSize = outSizePtr.readUint32();
  const u8 = new Uint8Array(wasi.memory.buffer);
  return decodeTagData(
    new Uint8Array(u8.slice(resultPtr, resultPtr + outSize)),
  );
}

/**
 * The `_delta` wire list for a property map, matching the handle's save path:
 * canonical wire keys, empty lists as clears.
 */
function writeDeltaOf(tags: ExtendedTag): {
  key: string;
  values: string[];
  remove: boolean;
}[] {
  const delta: { key: string; values: string[]; remove: boolean }[] = [];
  for (const [key, value] of Object.entries(tags)) {
    if (key.startsWith("_") || value === undefined) continue;
    const wireKey = toTagLibKey(fromTagLibKey(key));
    const values =
      value === ""
        ? []
        : Array.isArray(value)
          ? value.map(String)
          : [String(value)];
    delta.push({ key: wireKey, values, remove: values.length === 0 });
  }
  return delta;
}

export function writeTagsWasi(
  wasi: WasiModule,
  virtualPath: string,
  tags: ExtendedTag,
): void {
  using arena = new WasmArena(wasi);
  const pathAlloc = arena.allocString(virtualPath);
  // MP4 keeps its written-properties delta (the atom model); every other
  // format takes the `_delta` control key (write-intent Task 8).
  const isMp4 = /\.(m4a|mp4)$/i.test(virtualPath);
  const tagBytes = encodeTagData(
    isMp4 ? tags : ({ _delta: writeDeltaOf(tags) } as unknown as ExtendedTag),
  );
  const tagBuf = arena.allocBuffer(tagBytes);
  const outSizePtr = arena.allocUint32();

  const result = wasi.tl_write_tags(
    pathAlloc.ptr,
    0,
    0,
    tagBuf.ptr,
    tagBuf.size,
    0,
    outSizePtr.ptr,
  );
  if (result !== 0) {
    const errPtr = wasi.tl_get_last_error();
    const errMsg = readCString(wasi.memory, errPtr);
    throw new Error(`tl_write_tags failed for ${virtualPath}: ${errMsg}`);
  }
}
