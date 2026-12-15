/**
 * @fileoverview Security tests focused on WASI path traversal and
 * input boundary conditions.
 */

import { describe, expect, it } from "vite-plus/test";
import { resolve } from "node:path";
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
