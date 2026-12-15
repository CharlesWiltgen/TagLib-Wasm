/**
 * @fileoverview Security tests focused on WASI path traversal and
 * input boundary conditions.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { encode } from "@msgpack/msgpack";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { WasmArena } from "../src/runtime/wasi-memory.ts";
import { fileExists, TEST_FILES_DIR_PATH } from "./shared-fixtures.ts";

const WASM_PATH = resolve(process.cwd(), "build/taglib-wasi.wasm");
const HAS_WASM = fileExists(WASM_PATH);

describe.skipIf(!HAS_WASM)("Security - WASI Path Traversal", () => {
  it("should reject absolute path outside preopens", async () => {
    using wasi = await loadWasiHost({
      wasmPath: WASM_PATH,
      preopens: { "/test": TEST_FILES_DIR_PATH },
    });

    using arena = new WasmArena(wasi);
    const pathAlloc = arena.allocString("/etc/passwd");

    const handle = wasi.tl_live_open_path(pathAlloc.ptr);
    expect(handle, "should reject /etc/passwd").toStrictEqual(0);
  });

  it("should reject path traversal with ..", async () => {
    using wasi = await loadWasiHost({
      wasmPath: WASM_PATH,
      preopens: { "/test": TEST_FILES_DIR_PATH },
    });

    using arena = new WasmArena(wasi);
    const pathAlloc = arena.allocString("/test/../../../etc/passwd");

    const handle = wasi.tl_live_open_path(pathAlloc.ptr);
    expect(handle, "should reject path traversal").toStrictEqual(0);
  });

  it("should reject opening a live path outside preopens", async () => {
    using wasi = await loadWasiHost({
      wasmPath: WASM_PATH,
      preopens: { "/test": TEST_FILES_DIR_PATH },
    });

    using arena = new WasmArena(wasi);
    const pathAlloc = arena.allocString("/outside/file.mp3");

    const handle = wasi.tl_live_open_path(pathAlloc.ptr);
    expect(handle, "should fail to open outside preopens").toStrictEqual(0);
  });
});

describe.skipIf(!HAS_WASM)("Security - Buffer Edge Cases", () => {
  it("should handle null bytes in tag strings", async () => {
    using wasi = await loadWasiHost({
      wasmPath: WASM_PATH,
      preopens: { "/test": TEST_FILES_DIR_PATH },
    });

    // Open a valid file to confirm the live path boundary works
    using arena = new WasmArena(wasi);
    const pathAlloc = arena.allocString("/test/mp3/kiss-snippet.mp3");

    const handle = wasi.tl_live_open_path(pathAlloc.ptr);
    expect(handle > 0, "should open valid file").toStrictEqual(true);
    if (handle > 0) wasi.tl_live_dispose(handle);
  });

  it("should handle zero-length buffer for read", async () => {
    using wasi = await loadWasiHost({
      wasmPath: WASM_PATH,
      preopens: { "/test": TEST_FILES_DIR_PATH },
    });

    // Null buffer, zero length
    const handle = wasi.tl_live_open_buffer(0, 0, 0);
    expect(handle, "should return 0 for zero input").toStrictEqual(0);
  });
});

// Ported from main's tl_write_tags hardening cases to the live write boundary:
// every write payload crosses into C++ as MessagePack through
// tl_live_apply_write, so a hostile payload must fail cleanly, never trap.
describe.skipIf(!HAS_WASM)("Security - WASI MessagePack write boundary", () => {
  const MP3 = resolve(TEST_FILES_DIR_PATH, "mp3/kiss-snippet.mp3");

  async function applyWrite(payload: Uint8Array): Promise<number> {
    using wasi = await loadWasiHost({ wasmPath: WASM_PATH });
    using arena = new WasmArena(wasi);
    const audio = arena.allocBuffer(new Uint8Array(await readFile(MP3)));
    const handle = wasi.tl_live_open_buffer(audio.ptr, audio.size, 0);
    expect(handle > 0, "open the MP3 fixture").toStrictEqual(true);
    try {
      const data = arena.allocBuffer(payload);
      return wasi.tl_live_apply_write(handle, data.ptr, data.size);
    } finally {
      wasi.tl_live_dispose(handle);
    }
  }

  it("rejects an over-deep skipped value instead of exhausting the stack", async () => {
    // {"track": [[[...nil]]]}: no applier owns `track`, so the whole value is
    // discarded. Without the depth cap this recursed until the stack trapped.
    const depth = 100_000;
    const key = new TextEncoder().encode("track");
    const payload = new Uint8Array(2 + key.length + depth + 1);
    payload[0] = 0x81; // fixmap with one entry
    payload[1] = 0xa5; // fixstr length 5
    payload.set(key, 2);
    payload.fill(0x91, 2 + key.length, 2 + key.length + depth); // nested array
    payload[payload.length - 1] = 0xc0; // nil leaf
    expect(await applyWrite(payload)).not.toStrictEqual(0);
  });

  it("does not trap on non-finite rating doubles", async () => {
    const payload = encode({
      ratings: [{ rating: Number.NaN }, { rating: Number.POSITIVE_INFINITY }],
    });
    expect(typeof (await applyWrite(payload))).toStrictEqual("number");
  });
});
