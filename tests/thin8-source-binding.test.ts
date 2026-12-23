/**
 * Thin-8: source reads bind to an opened descriptor and verify that
 * descriptor's identity+version before and after the read.
 *
 * Regressions:
 *  - temporary symlink retarget during an async partial-save source re-read
 *    (retargeted to same-length B, restored to A before the read returns)
 *  - the same temporary retarget during path-mode checksum reads (whole file
 *    and STREAMINFO window)
 *  - identity-absent path handles refuse instead of silently skipping checks
 */
import { rmSync, symlinkSync } from "node:fs";
import {
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  _resetPlatformIO,
  _setPlatformIOForTesting,
  getPlatformIO,
  type PlatformIO,
} from "../src/runtime/platform-io.ts";
import { TagLib } from "../src/taglib.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { getNodeFsSync } from "../src/utils/node-fs.ts";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { WasiToTagLibAdapter } from "../src/runtime/wasi-adapter/adapter.ts";
import { createNodeFsProvider } from "../src/runtime/wasi-fs-node.ts";
import type { FileSystemProvider } from "../src/runtime/wasi-fs-provider.ts";
import { openWasiPath } from "../src/taglib/open-audio-file.ts";
import { getPreopens } from "../src/runtime/unified-loader/module-loading.ts";

const FLAC = "tests/test-files/flac/kiss-snippet.flac";
const SMALL_WINDOWS = {
  partial: true,
  maxHeaderSize: 4096,
  maxFooterSize: 1024,
} as const;

afterEach(() => {
  _resetPlatformIO();
});

/** Same-length FLAC B: title "Kiss" -> "Mist" and one STREAMINFO MD5 byte. */
function mutateFlacSameLength(source: Uint8Array): Uint8Array {
  const out = source.slice();
  const needle = new TextEncoder().encode("Kiss");
  const at = out.findIndex((_, i) =>
    needle.every((byte, j) => out[i + j] === byte),
  );
  if (at < 0) throw new Error("FLAC title Kiss not found");
  out.set(new TextEncoder().encode("Mist"), at);
  out[26] ^= 0xff; // STREAMINFO MD5 byte: changes basis:pcm digest
  return out;
}

type AsyncRead = (path: string, ...rest: unknown[]) => Promise<unknown>;

/**
 * Wrap an IO whose read calls retarget `alias` to `targetB`, perform the
 * real read (opening B), then restore `alias` to `targetA` before returning.
 * The caller sees A at every pathname check; only a descriptor-bound check
 * can see that the bytes came from B.
 */
function temporaryRetargetIO(
  readPath: string,
  alias: string,
  targetA: string,
  targetB: string,
  onRetarget: () => void,
): PlatformIO {
  const real = getPlatformIO();
  const swap = async (target: string) => {
    await rm(alias, { force: true });
    await symlink(target, alias);
  };
  const run = async (
    original: AsyncRead,
    path: string,
    rest: unknown[],
  ): Promise<unknown> => {
    if (path !== readPath) {
      return await original(path, ...rest);
    }
    onRetarget();
    await swap(targetB);
    try {
      return await original(path, ...rest);
    } finally {
      await swap(targetA);
    }
  };
  const wrapped: PlatformIO = {
    ...real,
    readFile(path: string, ...rest: unknown[]) {
      return run(
        (real.readFile as unknown as AsyncRead).bind(real),
        path,
        rest,
      ) as ReturnType<PlatformIO["readFile"]>;
    },
  };
  if (real.readPartial) {
    const originalPartial = (real.readPartial as unknown as AsyncRead).bind(
      real,
    );
    wrapped.readPartial = (
      path: string,
      headerSize: number,
      footerSize: number,
      ...rest: unknown[]
    ) =>
      run(originalPartial, path, [
        headerSize,
        footerSize,
        ...rest,
      ]) as ReturnType<NonNullable<PlatformIO["readPartial"]>>;
  }
  return wrapped;
}

describe("descriptor-bound source reads", () => {
  it("[emscripten] refuses a partial save whose source read was temporarily retargeted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin8-retarget-"));
    const targetA = join(dir, "a.flac");
    const targetB = join(dir, "b.flac");
    const alias = join(dir, "alias.flac");
    const original = new Uint8Array(await readFile(FLAC));
    const replacement = mutateFlacSameLength(original);
    expect(replacement.length).toStrictEqual(original.length);
    await writeFile(targetA, original);
    await writeFile(targetB, replacement);
    await symlink(targetA, alias);
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    try {
      const file = await tl.open(alias, SMALL_WINDOWS);
      try {
        expectThrows(
          () => file.getFileBuffer(),
          "INVALID_ARGUMENT",
          "the start and the end",
        );
        file.tag().setTitle("Edited A");
        let retargeted = false;
        _setPlatformIOForTesting(
          temporaryRetargetIO(alias, alias, targetA, targetB, () => {
            retargeted = true;
          }),
        );
        await expectRejects(
          () => file.saveToFile(),
          "FILE_CHANGED",
          "changed before it was read",
        );
        expect(retargeted).toStrictEqual(true);
      } finally {
        file.dispose();
      }
      expect(
        new Uint8Array(await readFile(targetA)),
        "A must not receive edits rendered from B",
      ).toStrictEqual(original);
      expect(
        new Uint8Array(await readFile(targetB)),
        "B must stay untouched",
      ).toStrictEqual(replacement);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[emscripten] rejects a checksum whose source read was temporarily retargeted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin8-checksum-"));
    const targetA = join(dir, "a.flac");
    const targetB = join(dir, "b.flac");
    const alias = join(dir, "alias.flac");
    const original = new Uint8Array(await readFile(FLAC));
    await writeFile(targetA, original);
    await writeFile(targetB, mutateFlacSameLength(original));
    await symlink(targetA, alias);
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    try {
      const file = await tl.open(alias, SMALL_WINDOWS);
      try {
        let retargeted = false;
        _setPlatformIOForTesting(
          temporaryRetargetIO(alias, alias, targetA, targetB, () => {
            retargeted = true;
          }),
        );
        await expectRejects(
          () => file.mediaChecksum(),
          "FILE_CHANGED",
          "changed before it was read",
        );
        expect(retargeted).toStrictEqual(true);
      } finally {
        file.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  for (const backend of ["wasi", "emscripten"] as const) {
    it.skipIf(process.platform === "win32")(
      `[${backend}] a checksum is that of the open file, whatever its path leads to now`,
      async () => {
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin8-checksum-"));
        const original = new Uint8Array(await readFile(FLAC));
        const [a, b] = [join(dir, "a.flac"), join(dir, "b.flac")];
        await writeFile(a, original);
        await writeFile(b, mutateFlacSameLength(original));
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const inMemory = await tl.open(original);
        const file = await tl.open(a, { partial: false });
        const sums = async (of: typeof file) => [
          await of.mediaChecksum(),
          await of.mediaChecksum({ basis: "pcm" }),
        ];
        try {
          const expected = await sums(inMemory);
          await rm(a);
          expect(await sums(file)).toStrictEqual(expected);
          await rename(b, a);
          expect(await sums(file)).toStrictEqual(expected);
        } finally {
          file.dispose();
          inMemory.dispose();
          await rm(dir, { recursive: true, force: true });
        }
      },
    );
  }

  it("[wasi] refuses readback and checksum when the source identity cannot be established", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin8-noidentity-"));
    const source = join(dir, "source.flac");
    await writeFile(source, new Uint8Array(await readFile(FLAC)));
    const baseFs = await createNodeFsProvider();
    const noIdentityFs: FileSystemProvider = {
      ...baseFs,
      openSync(path, options) {
        const handle = baseFs.openSync(path, options);
        return {
          identity: () => undefined,
          readSync: (target) => handle.readSync(target),
          writeSync: (data) => handle.writeSync(data),
          seekSync: (offset, whence) => handle.seekSync(offset, whence),
          truncateSync: (size) => handle.truncateSync(size),
          close: () => handle.close(),
        };
      },
    };
    const fs = getNodeFsSync() as unknown as {
      statSync: (p: string) => { ino?: number };
    };
    const originalStat = fs.statSync;
    fs.statSync = (p: string) => {
      const info = originalStat(p);
      return p === source ? { ...info, ino: 0 } : info;
    };
    using wasi = await loadWasiHost({
      wasmPath: "build/taglib-wasi.wasm",
      preopens: getPreopens(),
      fs: noIdentityFs,
    });
    const adapter = new WasiToTagLibAdapter(wasi);
    Object.assign(adapter, { isWasi: true });
    try {
      const file = await openWasiPath(adapter, source, source);
      if (file === undefined)
        throw new Error("openWasiPath returned undefined");
      try {
        expectThrows(() => file.getFileBuffer(), "ENVIRONMENT", "identity");
        await expectRejects(
          () => file.mediaChecksum(),
          "ENVIRONMENT",
          "identity",
        );
      } finally {
        file.dispose();
      }
    } finally {
      fs.statSync = originalStat;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[wasi] rejects a symlink retargeted during the original WASI path open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin9-open-retarget-"));
    const targetA = join(dir, "a.flac");
    const targetB = join(dir, "b.flac");
    const alias = join(dir, "alias.flac");
    const original = new Uint8Array(await readFile(FLAC));
    const replacement = mutateFlacSameLength(original);
    await writeFile(targetA, original);
    await writeFile(targetB, replacement);
    await symlink(targetA, alias);
    const baseFs = await createNodeFsProvider();
    let retargeted = false;
    const retargetFs: FileSystemProvider = {
      ...baseFs,
      openSync(path, options) {
        const normalized = (p: string) => p.replaceAll("\\", "/");
        if (normalized(path) !== normalized(alias)) {
          return baseFs.openSync(path, options);
        }
        retargeted = true;
        rmSync(alias, { force: true });
        symlinkSync(targetB, alias);
        try {
          return baseFs.openSync(path, options);
        } finally {
          rmSync(alias, { force: true });
          symlinkSync(targetA, alias);
        }
      },
    };
    using wasi = await loadWasiHost({
      wasmPath: "build/taglib-wasi.wasm",
      preopens: getPreopens(),
      fs: retargetFs,
    });
    const adapter = new WasiToTagLibAdapter(wasi);
    Object.assign(adapter, { isWasi: true });
    try {
      await expectRejects(
        () => openWasiPath(adapter, alias, alias),
        "FILE_CHANGED",
        "changed while it was being read",
      );
      expect(retargeted).toStrictEqual(true);
      expect(wasi.tl_live_handle_count()).toStrictEqual(0);
      expect(new Uint8Array(await readFile(targetA))).toStrictEqual(original);
      expect(new Uint8Array(await readFile(targetB))).toStrictEqual(
        replacement,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[emscripten] refuses a partial save when the source identity cannot be established", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin8-noidentity-"));
    const source = join(dir, "source.flac");
    await writeFile(source, new Uint8Array(await readFile(FLAC)));
    const fs = getNodeFsSync() as unknown as {
      statSync: (p: string) => { ino?: number };
    };
    const originalStat = fs.statSync;
    fs.statSync = (p: string) => {
      const info = originalStat(p);
      return p === source ? { ...info, ino: 0 } : info;
    };
    const real = getPlatformIO();
    const originalPartial = real.readPartial?.bind(real);
    _setPlatformIOForTesting({
      ...real,
      async readFile(path, expected) {
        const result = await real.readFile(path, expected);
        if (path !== source) return result;
        return {
          ...(result as unknown as Record<string, unknown>),
          identity: undefined,
        } as unknown as typeof result;
      },
      ...(originalPartial
        ? {
            async readPartial(path, headerSize, footerSize, expected) {
              const result = await originalPartial(
                path,
                headerSize,
                footerSize,
                expected,
              );
              if (path !== source) return result;
              return {
                ...(result as unknown as Record<string, unknown>),
                identity: undefined,
              } as unknown as typeof result;
            },
          }
        : {}),
    });
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    try {
      const file = await tl.open(source, SMALL_WINDOWS);
      try {
        expectThrows(
          () => file.getFileBuffer(),
          "INVALID_ARGUMENT",
          "the start and the end",
        );
        file.tag().setTitle("No Identity");
        await expectRejects(() => file.saveToFile(), "ENVIRONMENT", "identity");
      } finally {
        file.dispose();
      }
    } finally {
      fs.statSync = originalStat;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
