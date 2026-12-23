/**
 * Thin-10: a save in the C++ code writes into memory only (the publisher is
 * the only one that writes files), and a WASI host open failure closes the
 * descriptor it acquired.
 */
import { encodeMessagePack } from "../src/msgpack/encoder.ts";
import { toNativePropertyPatch } from "../src/taglib/property-merge.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { WasiFileHandle } from "../src/runtime/wasi-adapter/file-handle.ts";
import { WasmArena } from "../src/runtime/wasi-memory.ts";
import { createNodeFsProvider } from "../src/runtime/wasi-fs-node.ts";
import type { FileSystemProvider } from "../src/runtime/wasi-fs-provider.ts";
import { toWasiPath } from "../src/taglib/open-audio-file.ts";

const MP3 = "tests/test-files/mp3/kiss-snippet.mp3";

function virtualDirFor(dir: string): string {
  const mapped = toWasiPath(dir);
  return mapped.length > 1 && mapped.endsWith("/")
    ? mapped.slice(0, -1)
    : mapped;
}

describe("WASI native save boundary", () => {
  it("a direct native save of a file opened by path does not touch the source", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-native-"));
    const source = join(dir, "source.mp3");
    const original = new Uint8Array(await readFile(MP3));
    await writeFile(source, original);
    const virtualDir = virtualDirFor(dir);
    const guestPath = `${virtualDir}/source.mp3`;
    using wasi = await loadWasiHost({
      wasmPath: "build/taglib-wasi.wasm",
      preopens: { [virtualDir]: dir },
    });
    try {
      using arena = new WasmArena(wasi);
      const pathAlloc = arena.allocString(guestPath);
      const handle = wasi.tl_live_open_path(pathAlloc.ptr);
      expect(handle).not.toStrictEqual(0);
      try {
        const patch = arena.allocBuffer(
          encodeMessagePack(
            toNativePropertyPatch({ TITLE: ["Native Direct"] }),
          ),
        );
        expect(
          wasi.tl_live_set_properties(
            handle,
            patch.ptr,
            patch.size,
            arena.allocUint32().ptr,
          ),
        ).not.toStrictEqual(0);
        expect(wasi.tl_live_save(handle, 4, 0)).toStrictEqual(0);
      } finally {
        wasi.tl_live_dispose(handle);
      }
      expect(new Uint8Array(await readFile(source))).toStrictEqual(original);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a save of the WASI FileHandle does not touch the source", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-handle-"));
    const source = join(dir, "source.mp3");
    const original = new Uint8Array(await readFile(MP3));
    await writeFile(source, original);
    const virtualDir = virtualDirFor(dir);
    const guestPath = `${virtualDir}/source.mp3`;
    using wasi = await loadWasiHost({
      wasmPath: "build/taglib-wasi.wasm",
      preopens: { [virtualDir]: dir },
    });
    const handle = new WasiFileHandle(wasi);
    try {
      expect(handle.loadFromPath(guestPath)).toStrictEqual(true);
      handle.setProperties({ TITLE: ["Handle Direct"] });
      handle.save();
      expect(new Uint8Array(await readFile(source))).toStrictEqual(original);
    } finally {
      handle.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("WASI host descriptor cleanup", () => {
  it("closes an opened descriptor when identity capture fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-host-"));
    const source = join(dir, "source.mp3");
    await writeFile(source, new Uint8Array(await readFile(MP3)));
    const virtualDir = virtualDirFor(dir);
    const base = await createNodeFsProvider();
    let closed = false;
    const fs: FileSystemProvider = {
      ...base,
      openSync(path, options) {
        const handle = base.openSync(path, options);
        return {
          identity: () => {
            throw new Error("fstat failed");
          },
          readSync: (target) => handle.readSync(target),
          writeSync: (data) => handle.writeSync(data),
          seekSync: (offset, whence) => handle.seekSync(offset, whence),
          truncateSync: (size) => handle.truncateSync(size),
          close: () => {
            closed = true;
            handle.close();
          },
        };
      },
    };
    using wasi = await loadWasiHost({
      wasmPath: "build/taglib-wasi.wasm",
      preopens: { [virtualDir]: dir },
      fs,
    });
    try {
      using arena = new WasmArena(wasi);
      const pathAlloc = arena.allocString(`${virtualDir}/source.mp3`);
      expect(wasi.tl_live_open_path(pathAlloc.ptr)).toStrictEqual(0);
      expect(closed).toStrictEqual(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
