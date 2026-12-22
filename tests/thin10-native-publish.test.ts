/**
 * Thin-10: native WASI rendering requires private resident bytes (the
 * publisher is the only filesystem write authority), atomic publication checks
 * the written descriptor's identity against the temp pathname, and a WASI host
 * open failure closes the descriptor it acquired.
 */
import { encodePropertyMap } from "../src/msgpack/encoder.ts";
import { toNativePropertyPatch } from "../src/taglib/property-merge.ts";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { FileOperationError } from "../src/errors.ts";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { WasiFileHandle } from "../src/runtime/wasi-adapter/file-handle.ts";
import { WasmArena } from "../src/runtime/wasi-memory.ts";
import { createNodeFsProvider } from "../src/runtime/wasi-fs-node.ts";
import type { FileSystemProvider } from "../src/runtime/wasi-fs-provider.ts";
import { toWasiPath } from "../src/taglib/open-audio-file.ts";
import { commitBytesSync } from "../src/utils/publish.ts";
import { getNodeFsSync } from "../src/utils/node-fs.ts";
import { expectThrows } from "./_assert-helpers.ts";

const MP3 = "tests/test-files/mp3/kiss-snippet.mp3";

function virtualDirFor(dir: string): string {
  const mapped = toWasiPath(dir);
  return mapped.length > 1 && mapped.endsWith("/")
    ? mapped.slice(0, -1)
    : mapped;
}

describe("WASI native save boundary", () => {
  it("refuses a direct native save on a path-backed handle without touching the source", async () => {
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
          encodePropertyMap(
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
        expect(wasi.tl_live_save(handle, 4, 0)).not.toStrictEqual(0);
      } finally {
        wasi.tl_live_dispose(handle);
      }
      expect(new Uint8Array(await readFile(source))).toStrictEqual(original);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses the exposed WASI FileHandle path save without touching the source", async () => {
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
      const outcome = handle.save();
      expect(outcome.status).toStrictEqual("failed");
      expect(new Uint8Array(await readFile(source))).toStrictEqual(original);
    } finally {
      handle.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

type PatchableNodeFs = {
  openSync: (path: string, flags: string | number, mode?: number) => number;
  closeSync: (fd: number) => void;
};

describe("atomic publication temp identity", () => {
  it("refuses a temp replaced after the written descriptor closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-temp-"));
    const target = join(dir, "out.mp3");
    const bytes = new Uint8Array(await readFile(MP3));
    const sentinel = Uint8Array.from([0xaa, 0xbb, 0xcc]);
    const fs = getNodeFsSync() as unknown as PatchableNodeFs;
    const originalOpen = fs.openSync;
    const originalClose = fs.closeSync;
    const originalOpenBound = originalOpen.bind(fs);
    const originalCloseBound = originalClose.bind(fs);
    let tempPath: string | undefined;
    let replaced = false;
    fs.openSync = function (path: string, flags: string | number, mode) {
      const fd = originalOpenBound(path, flags, mode);
      if (path.includes(".taglib-") && path.endsWith(".tmp")) tempPath = path;
      return fd;
    };
    fs.closeSync = function (fd: number) {
      originalCloseBound(fd);
      if (tempPath !== undefined && !replaced) {
        replaced = true;
        const other = `${tempPath}.other`;
        writeFileSync(other, sentinel);
        rmSync(tempPath, { force: true });
        renameSync(other, tempPath);
      }
    };
    try {
      expectThrows(
        () => commitBytesSync(target, bytes, { kind: "absent" }),
        FileOperationError,
      );
      expect(replaced).toStrictEqual(true);
      expect(tempPath).toBeDefined();
      expect(existsSync(target), "the replacement must not be published").toBe(
        false,
      );
      expect(
        new Uint8Array(readFileSync(tempPath!)),
        "cleanup must not delete another owner's replacement",
      ).toStrictEqual(sentinel);
    } finally {
      fs.openSync = originalOpen;
      fs.closeSync = originalClose;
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
