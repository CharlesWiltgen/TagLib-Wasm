/**
 * Persistence/publication cleanup regressions: full handles save their live
 * object, publication is transactional (symlink realpath, identity version,
 * hard links, permissions), and a save-as resets the live baseline.
 */
import { afterAll, describe, expect, it } from "vite-plus/test";
import {
  chmodSync,
  linkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TagLib } from "../src/taglib.ts";
import type { WasmFileHandle } from "../src/wasm.ts";
import { resolveFileIdentity, resolveRealPath } from "../src/utils/file.ts";
import { getNodeFsSync } from "../src/utils/node-fs.ts";
import { commitBytesSync } from "../src/utils/publish.ts";
import {
  _resetPlatformIO,
  _setPlatformIOForTesting,
  getPlatformIO,
} from "../src/runtime/platform-io.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import {
  cleanupTempFiles,
  createTempFile,
  TEST_PICTURES,
} from "./test-utils.ts";

const MP3 = join(process.cwd(), "tests/test-files/mp3/kiss-snippet.mp3");
const FLAC = join(process.cwd(), "tests/test-files/flac/kiss-snippet.flac");
const WINDOWS = {
  partial: true,
  maxHeaderSize: 4096,
  maxFooterSize: 1024,
} as const;
type Backend = "wasi" | "emscripten";
const BACKENDS: readonly Backend[] = ["wasi", "emscripten"];
const enc = new TextEncoder();
const latin1 = new TextDecoder("latin1");

afterAll(cleanupTempFiles);

async function bytesAt(path: string): Promise<Uint8Array<ArrayBuffer>> {
  return Uint8Array.from(await readFile(path));
}

async function titleAt(backend: Backend, path: string): Promise<string> {
  const tl = await TagLib.initialize({ forceWasmType: backend });
  const file = await tl.open(await bytesAt(path), { partial: false });
  try {
    return file.tag().title ?? "";
  } finally {
    file.dispose();
  }
}

async function mediaChecksumAt(
  backend: Backend,
  path: string,
): Promise<string> {
  const tl = await TagLib.initialize({ forceWasmType: backend });
  const file = await tl.open(await bytesAt(path), { partial: false });
  try {
    return (await file.mediaChecksum()).hex;
  } finally {
    file.dispose();
  }
}

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function withId3v1(bytes: Uint8Array): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(enc.encode("TAG"), 0);
  tag.set(enc.encode("V1 Title"), 3);
  tag.set(enc.encode("V1 Artist"), 33);
  tag.set(enc.encode("V1 Comment"), 97);
  tag[127] = 17;
  return cat(bytes, tag);
}

function hasId3v1(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 128 &&
    latin1.decode(bytes.subarray(bytes.length - 128, bytes.length - 125)) ===
      "TAG"
  );
}

describe("full handle source identity", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects a replaced source for saveToFile() and save()`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const path = await createTempFile(".mp3");
      await writeFile(path, await bytesAt(MP3));
      const replacement = await bytesAt(FLAC);
      const file = await tl.open(path, { partial: false });
      try {
        file.tag().setTitle("Stale Edit");
        await writeFile(path, replacement);
        await expectRejects(
          () => file.saveToFile(),
          "FILE_CHANGED",
          "changed since it was opened",
        );
        expect(await bytesAt(path)).toStrictEqual(replacement);

        file.tag().setTitle("Stale Sync");
        expectThrows(
          () => file.save(),
          "FILE_CHANGED",
          "changed since it was opened",
        );
        expect(await bytesAt(path)).toStrictEqual(replacement);
      } finally {
        file.dispose();
        await rm(path).catch(() => {});
      }
    });
  }

  it("[emscripten] keeps the open-time identity after a save-as to a different destination", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-generation-"));
    const src = join(dir, "src.mp3");
    const dst = join(dir, "dst.mp3");
    await writeFile(src, await bytesAt(MP3));
    const replacement = await bytesAt(FLAC);
    const file = await tl.open(src, { partial: false });
    try {
      file.tag().setTitle("Saved As");
      // The source is replaced externally while the buffer-backed handle
      // still has the original bytes. A save-as to another destination stays
      // allowed, but it must not adopt the replacement's identity as its own
      // generation.
      await writeFile(src, replacement);
      await file.saveToFile(dst);
      expect(await titleAt("emscripten", dst)).toStrictEqual("Saved As");
      expectThrows(
        () => file.save(),
        "FILE_CHANGED",
        "changed since it was opened",
      );
      await expectRejects(
        () => file.saveToFile(),
        "FILE_CHANGED",
        "changed since it was opened",
      );
      expect(await bytesAt(src)).toStrictEqual(replacement);
    } finally {
      file.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[wasi] rejects a path-backed save-as when the source is overwritten in place", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-wasi-saveas-"));
    const src = join(dir, "src.mp3");
    const dst = join(dir, "dst.mp3");
    await writeFile(src, await bytesAt(MP3));
    const beforeIno = (await stat(src)).ino;
    const replacement = await bytesAt(FLAC);
    const file = await wasi.open(src);
    try {
      file.tag().setTitle("Stale Path Backing");
      await writeFile(src, replacement);
      expect(
        (await stat(src)).ino,
        "writeFile truncates the same inode in place",
      ).toStrictEqual(beforeIno);
      await expectRejects(
        () => file.saveToFile(dst),
        "FILE_CHANGED",
        "changed since it was opened",
      );
      expect(await bytesAt(src)).toStrictEqual(replacement);
      await expectRejects(() => stat(dst), Error);
    } finally {
      file.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[wasi] keeps the original audio payload on a path-backed save-as", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-wasi-payload-"));
    const src = join(dir, "src.mp3");
    const dst = join(dir, "dst.mp3");
    await writeFile(src, await bytesAt(MP3));
    const originalPayload = await mediaChecksumAt("wasi", src);
    const file = await wasi.open(src);
    try {
      file.tag().setTitle("Payload Preserved");
      await file.saveToFile(dst);
    } finally {
      file.dispose();
    }
    try {
      expect(await mediaChecksumAt("wasi", dst)).toStrictEqual(originalPayload);
      expect(await mediaChecksumAt("wasi", src)).toStrictEqual(originalPayload);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  for (const backend of BACKENDS) {
    it(`[${backend}] refuses to recreate a source that disappeared`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-missing-"));
      const src = join(dir, "src.mp3");
      await writeFile(src, await bytesAt(MP3));
      const file = await tl.open(src, { partial: false });
      try {
        file.tag().setTitle("Recreated?");
        await rm(src);
        await expectRejects(
          () => file.saveToFile(),
          "FILE_CHANGED",
          "changed since it was opened",
        );
        await expectRejects(() => stat(src), Error);
      } finally {
        file.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  it("[emscripten] detects a same-inode modification by size/version", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    const original = await bytesAt(MP3);
    await writeFile(path, original);
    const file = await tl.open(path, { partial: false });
    try {
      const before = await stat(path);
      file.tag().setTitle("Stale");
      // Same inode, different bytes/length.
      await writeFile(path, withId3v1(original));
      const after = await stat(path);
      expect(after.ino).toStrictEqual(before.ino);
      await expectRejects(
        () => file.saveToFile(),
        "FILE_CHANGED",
        "changed since it was opened",
      );
      expect(await bytesAt(path)).toStrictEqual(withId3v1(original));
    } finally {
      file.dispose();
      await rm(path).catch(() => {});
    }
  });
});

describe("publication failure and retry", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] invalidates the handle after a failed publication and recovers on reopen`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-publish-"));
      const bad = join(dir, "missing", "out.mp3");
      const good = join(dir, "out.mp3");
      const file = await tl.open(await bytesAt(MP3), { partial: false });
      try {
        file.addPicture(TEST_PICTURES.frontCover);
        await expectRejects(() => file.saveToFile(bad), "FILE_NOT_FOUND");
        expect(
          file.isValid(),
          "the live object was rendered before publication failed",
        ).toStrictEqual(false);
        await expectRejects(() => file.saveToFile(good), "HANDLE_INVALIDATED");
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(await bytesAt(MP3), { partial: false });
      try {
        reopened.addPicture(TEST_PICTURES.frontCover);
        await reopened.saveToFile(good);
        const saved = await tl.open(await bytesAt(good), { partial: false });
        try {
          const pictures = saved.getPictures();
          expect(pictures).toHaveLength(1);
          expect(pictures[0].data).toStrictEqual(TEST_PICTURES.frontCover.data);
        } finally {
          saved.dispose();
        }
      } finally {
        reopened.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] invalidates a partial handle when publication fails after render`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-partial-fail-"));
      const bad = join(dir, "missing", "out.mp3");
      const good = join(dir, "out.mp3");
      const file = await tl.open(
        new File([await bytesAt(MP3)], "src.mp3"),
        WINDOWS,
      );
      try {
        expectThrows(
          () => file.getFileBuffer(),
          "INVALID_ARGUMENT",
          "the start and the end",
        );
        file.tag().setTitle("Lost On Failure");
        await expectRejects(() => file.saveToFile(bad), "FILE_NOT_FOUND");
        expect(file.isValid()).toStrictEqual(false);
        await expectRejects(
          () => file.saveToFile(good),
          "HANDLE_INVALIDATED",
          "Reopen the file",
        );
        expect(file.isValid()).toStrictEqual(false);
        await expectRejects(() => stat(good), Error);
      } finally {
        file.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] rejects a queued saveToFile after the first publication fails`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-partial-queued-"));
      const bad = join(dir, "missing", "out.mp3");
      const good = join(dir, "queued.mp3");
      const file = await tl.open(
        new File([await bytesAt(MP3)], "src.mp3"),
        WINDOWS,
      );
      try {
        file.tag().setTitle("Queued After Failure");
        const first = expectRejects(
          () => file.saveToFile(bad),
          "FILE_NOT_FOUND",
        );
        const second = expectRejects(
          () => file.saveToFile(good),
          "HANDLE_INVALIDATED",
        );
        await first;
        await second;
        expect(file.isValid()).toStrictEqual(false);
        await expectRejects(() => stat(good), Error);
      } finally {
        file.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] invalidates the handle when a lossy render cannot be published`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-lossy-fail-"));
      const bad = join(dir, "missing", "out.mp3");
      const good = join(dir, "out.mp3");
      const file = await tl.open(withId3v1(await bytesAt(MP3)), {
        partial: false,
      });
      try {
        // Rendering `{ id3v1: "remove" }` mutates the live object before the
        // publication fails; the handle must settle to an invalid state.
        await expectRejects(
          () => file.saveToFile(bad, { id3v1: "remove" }),
          "FILE_NOT_FOUND",
        );
        expect(file.isValid()).toStrictEqual(false);
        await expectRejects(() => file.saveToFile(good), "HANDLE_INVALIDATED");
      } finally {
        file.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe.skipIf(process.platform === "win32")("symlink publication", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] updates the target and preserves the symlink`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-symlink-"));
      const original = join(dir, "original.mp3");
      const alias = join(dir, "alias.mp3");
      await writeFile(original, await bytesAt(MP3));
      await symlink(original, alias);
      const file = await tl.open(alias, { partial: false });
      try {
        file.tag().setTitle("Via Symlink");
        await file.saveToFile();
      } finally {
        file.dispose();
      }
      try {
        expect((await lstat(alias)).isSymbolicLink()).toStrictEqual(true);
        expect(await readlink(alias)).toStrictEqual(original);
        expect(await titleAt(backend, original)).toStrictEqual("Via Symlink");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe.skipIf(process.platform === "win32")(
  "dangling symlink destination",
  () => {
    for (const backend of BACKENDS) {
      it(`[${backend}] refuses to replace a dangling symlink`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-dangling-"));
        const src = join(dir, "src.mp3");
        const missing = join(dir, "missing.mp3");
        const alias = join(dir, "alias.mp3");
        await writeFile(src, await bytesAt(MP3));
        await symlink(missing, alias);
        const file = await tl.open(src, { partial: false });
        try {
          file.tag().setTitle("Dangling");
          await expectRejects(
            () => file.saveToFile(alias),
            "FILE_NOT_FOUND",
            "symbolic link",
          );
        } finally {
          file.dispose();
        }
        try {
          expect((await lstat(alias)).isSymbolicLink()).toStrictEqual(true);
          expect(await readlink(alias)).toStrictEqual(missing);
          await expectRejects(() => stat(alias), Error);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });
    }
  },
);

describe.skipIf(process.platform === "win32")(
  "symlink retargeting and committed identity",
  () => {
    it("rejects a symlink retargeted during the commit", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-retarget-"));
      const targetA = join(dir, "a.mp3");
      const targetB = join(dir, "b.mp3");
      const alias = join(dir, "alias.mp3");
      const originalA = await bytesAt(MP3);
      const originalB = await bytesAt(FLAC);
      await writeFile(targetA, originalA);
      await writeFile(targetB, originalB);
      await symlink(targetA, alias);
      const expected = resolveFileIdentity(alias);
      expect(expected).toBeDefined();
      const fs = getNodeFsSync() as unknown as PatchableNodeFs;
      const originalFsync = fs.fsyncSync;
      let retargeted = false;
      fs.fsyncSync = (fd: number) => {
        originalFsync(fd);
        if (!retargeted) {
          retargeted = true;
          rmSync(alias);
          symlinkSync(targetB, alias);
        }
      };
      try {
        expectThrows(
          () =>
            commitBytesSync(alias, originalA, {
              kind: "existing",
              identity: expected!,
            }),
          "FILE_CHANGED",
          "changed",
        );
      } finally {
        fs.fsyncSync = originalFsync;
      }
      try {
        expect(await bytesAt(targetA)).toStrictEqual(originalA);
        expect(await bytesAt(targetB)).toStrictEqual(originalB);
        expect(await readlink(alias)).toStrictEqual(targetB);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    for (const backend of BACKENDS) {
      it(`[${backend}] settles in place using the publisher's committed identity`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-settled-"));
        const targetA = join(dir, "a.mp3");
        const targetB = join(dir, "b.mp3");
        const alias = join(dir, "alias.mp3");
        await writeFile(targetA, await bytesAt(MP3));
        const replacementB = await bytesAt(FLAC);
        await writeFile(targetB, replacementB);
        await symlink(targetA, alias);
        const file = await tl.open(alias, { partial: false });
        try {
          file.tag().setTitle("Publisher Identity");
          const resolvedA = resolveRealPath(targetA)!;
          const fs = getNodeFsSync() as unknown as PatchableNodeFs;
          const originalRename = fs.renameSync;
          let retargeted = false;
          fs.renameSync = (from: string, to: string) => {
            originalRename(from, to);
            if (to === resolvedA) {
              retargeted = true;
              rmSync(alias);
              symlinkSync(targetB, alias);
            }
          };
          try {
            await file.saveToFile();
          } finally {
            fs.renameSync = originalRename;
          }
          expect(retargeted).toStrictEqual(true);
          expect(await titleAt(backend, targetA)).toStrictEqual(
            "Publisher Identity",
          );
          expect(await bytesAt(targetB)).toStrictEqual(replacementB);
          expectThrows(
            () => file.save(),
            "FILE_CHANGED",
            "changed since it was opened",
          );
          await expectRejects(
            () => file.saveToFile(),
            "FILE_CHANGED",
            "changed since it was opened",
          );
          expect(await bytesAt(targetB)).toStrictEqual(replacementB);
        } finally {
          file.dispose();
          await rm(dir, { recursive: true, force: true });
        }
      });
    }

    for (const backend of BACKENDS) {
      it(`[${backend}] invalidates the handle when the committed identity cannot be established`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-no-identity-"));
        const src = join(dir, "src.mp3");
        const original = await bytesAt(MP3);
        await writeFile(src, original);
        const file = await tl.open(src, { partial: false });
        try {
          file.tag().setTitle("Unverified Identity");
          const fs = getNodeFsSync() as unknown as PatchableNodeFs & {
            lstatSync: (path: string) => {
              ino?: number;
              isFile?: () => boolean;
              isSymbolicLink?: () => boolean;
            };
          };
          const originalStat = fs.statSync;
          const originalLstat = fs.lstatSync;
          fs.statSync = (path: string) => {
            const info = originalStat(path) as { ino?: number };
            return path.includes(".taglib-") ? { ...info, ino: 0 } : info;
          };
          fs.lstatSync = (path: string) => {
            const info = originalLstat(path);
            if (!path.includes(".taglib-")) return info;
            const patched: {
              ino?: number;
              isFile?: () => boolean;
              isSymbolicLink?: () => boolean;
            } = { ...info, ino: 0 };
            if (typeof info.isFile === "function") {
              patched.isFile = info.isFile.bind(info);
            }
            if (typeof info.isSymbolicLink === "function") {
              patched.isSymbolicLink = info.isSymbolicLink.bind(info);
            }
            return patched;
          };
          try {
            await expectRejects(
              () => file.saveToFile(),
              "ENVIRONMENT",
              "identity",
            );
          } finally {
            fs.statSync = originalStat;
            fs.lstatSync = originalLstat;
          }
          expect(await bytesAt(src)).toStrictEqual(original);
          expect(file.isValid()).toStrictEqual(false);
          await expectRejects(
            () => file.saveToFile(),
            "HANDLE_INVALIDATED",
            "Reopen the file",
          );
        } finally {
          file.dispose();
          await rm(dir, { recursive: true, force: true });
        }
      });
    }
  },
);

describe("publication temp cleanup", () => {
  it("never unlinks a temp path this call did not create", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-temp-owned-"));
    const target = join(dir, "out.mp3");
    const crypto = globalThis.crypto;
    const originalRandomUUID = Object.getOwnPropertyDescriptor(
      crypto,
      "randomUUID",
    );
    try {
      await writeFile(target, await bytesAt(MP3));
      const resolved = resolveRealPath(target);
      expect(resolved).toBeDefined();
      const token = "00000000-0000-4000-8000-000000000000";
      Object.defineProperty(crypto, "randomUUID", {
        value: () => token,
        configurable: true,
      });
      const temp = `${resolved}.taglib-${token}.tmp`;
      const sentinel = Uint8Array.from([0xaa, 0xbb]);
      await writeFile(temp, sentinel);
      const bytes = await bytesAt(MP3);

      expectThrows(
        () =>
          commitBytesSync(target, bytes, {
            kind: "existing",
            identity: resolveFileIdentity(target)!,
          }),
        "IO_FAILED",
      );
      expect(
        await bytesAt(temp),
        "another owner's temp was removed",
      ).toStrictEqual(sentinel);
    } finally {
      if (originalRandomUUID === undefined) {
        Reflect.deleteProperty(crypto, "randomUUID");
      } else {
        Object.defineProperty(crypto, "randomUUID", originalRandomUUID);
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("publication expected identity", () => {
  it("rejects a destination that changed after validation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-expect-"));
    try {
      const target = join(dir, "out.mp3");
      await writeFile(target, await bytesAt(MP3));
      const expected = resolveFileIdentity(target);
      expect(expected).toBeDefined();
      const replacement = await bytesAt(FLAC);
      await writeFile(target, replacement);
      const bytes = await bytesAt(MP3);
      const expectation = {
        kind: "existing" as const,
        identity: expected!,
      };
      expectThrows(
        () => commitBytesSync(target, bytes, expectation),
        "FILE_CHANGED",
        "changed",
      );
      expect(await bytesAt(target)).toStrictEqual(replacement);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "never replaces a dangling symlink",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-dangling-sync-"));
      try {
        const missing = join(dir, "missing.mp3");
        const alias = join(dir, "alias.mp3");
        await symlink(missing, alias);
        const bytes = await bytesAt(MP3);
        expectThrows(
          () => commitBytesSync(alias, bytes, { kind: "absent" }),
          "FILE_NOT_FOUND",
          "symbolic link",
        );
        expect((await lstat(alias)).isSymbolicLink()).toStrictEqual(true);
        expect(await readlink(alias)).toStrictEqual(missing);
        await expectRejects(() => stat(alias), Error);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("rejects creating a destination that appeared after validation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-expect-absent-"));
    try {
      const target = join(dir, "out.mp3");
      const original = await bytesAt(MP3);
      await writeFile(target, original);
      const bytes = await bytesAt(FLAC);
      expectThrows(
        () => commitBytesSync(target, bytes, { kind: "absent" }),
        "FILE_CHANGED",
        "changed",
      );
      expect(await bytesAt(target)).toStrictEqual(original);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses an absent destination whose parent cannot be resolved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-expect-parent-"));
    try {
      const target = join(dir, "missing", "out.mp3");
      const bytes = await bytesAt(MP3);
      expectThrows(
        () => commitBytesSync(target, bytes, { kind: "absent" }),
        "FILE_NOT_FOUND",
        "ENOENT",
      );
      await expectRejects(() => stat(join(dir, "missing")), Error);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses an absent destination whose symlinked parent is retargeted during a partial save",
    async () => {
      const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
      const dir = await mkdtemp(join(tmpdir(), "taglib-expect-parent-link-"));
      const parentA = join(dir, "a");
      const parentB = join(dir, "b");
      const linkParent = join(dir, "link");
      await mkdir(parentA);
      await mkdir(parentB);
      await symlink(parentA, linkParent);
      const source = join(dir, "src.mp3");
      await writeFile(source, await bytesAt(MP3));
      const target = join(linkParent, "out.mp3");
      const real = getPlatformIO();
      let moved = false;
      try {
        _setPlatformIOForTesting({
          ...real,
          async readFile(path, expected) {
            const data = await real.readFile(path, expected);
            if (!moved) {
              moved = true;
              await rm(linkParent);
              await symlink(parentB, linkParent);
            }
            return data;
          },
        });
        const file = await tl.open(source, {
          partial: true,
          maxHeaderSize: 4096,
          maxFooterSize: 1024,
        });
        try {
          expectThrows(
            () => file.getFileBuffer(),
            "INVALID_ARGUMENT",
            "the start and the end",
          );
          file.tag().setTitle("Parent Retargeted");
          await expectRejects(
            () => file.saveToFile(target),
            "FILE_CHANGED",
            "changed before the save was finished",
          );
        } finally {
          file.dispose();
        }
        expect(moved).toStrictEqual(true);
        await expectRejects(() => stat(join(parentA, "out.mp3")), Error);
        await expectRejects(() => stat(join(parentB, "out.mp3")), Error);
      } finally {
        _resetPlatformIO();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("WASI path save in-flight state", () => {
  it("[wasi] retains edits made while a detached path save is in flight", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-wasi-flight-"));
    const src = join(dir, "src.mp3");
    const dst = join(dir, "dst.mp3");
    const dst2 = join(dir, "dst2.mp3");
    await writeFile(src, await bytesAt(MP3));
    const file = await wasi.open(src);
    try {
      file.tag().setTitle("First");
      const pending = file.saveToFile(dst);
      file.tag().setArtist("Second");
      await pending;
      expect(file.tag().title).toStrictEqual("First");
      expect(file.tag().artist).toStrictEqual("Second");
      await file.saveToFile(dst2);
    } finally {
      file.dispose();
    }
    try {
      const first = await wasi.open(await bytesAt(dst), { partial: false });
      try {
        expect(first.tag().title).toStrictEqual("First");
      } finally {
        first.dispose();
      }
      const second = await wasi.open(await bytesAt(dst2), {
        partial: false,
      });
      try {
        expect(second.tag().title).toStrictEqual("First");
        expect(second.tag().artist).toStrictEqual("Second");
      } finally {
        second.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // A save of a whole file commits inside its call. What another program does to the
  // file after that comes before the next call, which notes the file as it is then.
  it("saves again to a file that was moved or rewritten right after the last save", async () => {
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const meanwhile of ["moved", "rewritten"]) {
        const dir = await mkdtemp(join(tmpdir(), "taglib-again-"));
        try {
          const target = join(dir, "target.mp3");
          await writeFile(target, await bytesAt(MP3));
          const file = await tl.open(await bytesAt(MP3));
          file.setProperty("title", "One");
          const first = file.saveToFile(target);
          if (meanwhile === "moved") {
            renameSync(target, join(dir, "moved.mp3"));
          } else {
            writeFileSync(target, "another program's file");
          }
          file.setProperty("title", "Two");
          const second = file.saveToFile(target);
          const results = await Promise.allSettled([first, second]);
          file.dispose();
          expect(
            results.map(({ status }) => status),
            `${backend}: ${meanwhile}`,
          ).toStrictEqual(["fulfilled", "fulfilled"]);
          const saved = await tl.open(new Uint8Array(await readFile(target)));
          expect(saved.getProperty("title")).toStrictEqual(["Two"]);
          saved.dispose();
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    }
  });

  it("[wasi] serializes overlapping saveToFile calls in order", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-wasi-overlap-"));
    const dst1 = join(dir, "dst1.mp3");
    const dst2 = join(dir, "dst2.mp3");
    const bytes = await bytesAt(MP3);
    const source = new File([bytes], "src.mp3");
    const originalArrayBuffer = source.arrayBuffer.bind(source);
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let reads = 0;
    source.arrayBuffer = async () => {
      const data = await originalArrayBuffer();
      if (reads++ === 0) {
        started.resolve();
        await gate.promise;
      }
      return data;
    };
    const file = await wasi.open(source, WINDOWS);
    try {
      expectThrows(
        () => file.getFileBuffer(),
        "INVALID_ARGUMENT",
        "the start and the end",
      );
      file.tag().setTitle("First");
      const first = file.saveToFile(dst1);
      await started.promise;
      // The first read is suspended: the second call must queue, and its edit
      // belongs to the next batch.
      await expectRejects(() => stat(dst1), Error);
      file.tag().setTitle("Second");
      const second = file.saveToFile(dst2);
      gate.resolve();
      await Promise.all([first, second]);
      expect(file.tag().title).toStrictEqual("Second");
    } finally {
      file.dispose();
    }
    try {
      const a = await wasi.open(await bytesAt(dst1), { partial: false });
      try {
        expect(a.tag().title).toStrictEqual("First");
      } finally {
        a.dispose();
      }
      const b = await wasi.open(await bytesAt(dst2), { partial: false });
      try {
        expect(b.tag().title).toStrictEqual("Second");
      } finally {
        b.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  for (const backend of BACKENDS) {
    it(`[${backend}] rejects a sync save() while saveToFile() is in flight`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-sync-flight-"));
      const src = join(dir, "src.mp3");
      const dst = join(dir, "dst.mp3");
      await writeFile(src, await bytesAt(MP3));
      const file = await tl.open(src, { partial: false });
      try {
        file.tag().setTitle("Async");
        const pending = file.saveToFile(dst);
        expectThrows(() => file.save(), "SAVE_REFUSED", "saveToFile");
        await pending;
        expect(await titleAt(backend, dst)).toStrictEqual("Async");
        file.tag().setTitle("Sync");
        expect(file.save()).toStrictEqual(true);
      } finally {
        file.dispose();
      }
      try {
        expect(await titleAt(backend, src)).toStrictEqual("Sync");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("partial promotion retires the edit journal", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a retained MutableTag stops recording after promotion`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dst = await createTempFile(".mp3");
      const file = await tl.open(
        new File([await bytesAt(MP3)], "kiss.mp3"),
        WINDOWS,
      );
      let journal: unknown[] = [];
      try {
        expectThrows(
          () => file.getFileBuffer(),
          "INVALID_ARGUMENT",
          "the start and the end",
        );
        const internal = file as unknown as {
          backing: { edits: unknown[] };
        };
        journal = internal.backing.edits;
        const retained = file.tag();
        retained.setTitle("Promoted");
        expect(journal).toHaveLength(1);
        await file.saveToFile(dst);
        expect(journal, "the retired journal is cleared").toHaveLength(0);
        retained.setArtist("Retained");
        expect(
          journal,
          "a retained facade no longer accumulates snapshots",
        ).toHaveLength(0);
        expect(file.tag().title).toStrictEqual("Promoted");
        expect(retained.artist).toStrictEqual("Retained");
        expect(file.save()).toStrictEqual(true);
        const reopened = await tl.open(file.getFileBuffer(), {
          partial: false,
        });
        try {
          expect(reopened.tag().title).toStrictEqual("Promoted");
          expect(reopened.tag().artist).toStrictEqual("Retained");
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
        await rm(dst).catch(() => {});
      }
    });
  }
});

describe("cached audio properties after promotion", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] reports truthful duration and keeps chapter inference after a partial save-as promotes to full`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await bytesAt(MP3);
      const full = await tl.open(seed.slice(), { partial: false });
      const fullDuration = full.audioProperties()?.durationMs;
      full.dispose();
      const dst = await createTempFile(".mp3");
      const file = await tl.open(new File([seed.slice()], "kiss.mp3"), {
        partial: true,
        maxHeaderSize: 4096,
        maxFooterSize: 1024,
      });
      try {
        expectThrows(
          () => file.getFileBuffer(),
          "INVALID_ARGUMENT",
          "the start and the end",
        );
        expect(file.audioProperties()?.durationMs).toStrictEqual(fullDuration);
        file.tag().setTitle("Promoted");
        await file.saveToFile(dst);
        file.setChapters([
          { startTimeMs: 0, title: "Intro" },
          { startTimeMs: 1000, title: "Outro" },
        ]);
        await file.saveToFile(dst);
      } finally {
        file.dispose();
      }
      try {
        const reopened = await tl.open(await bytesAt(dst), {
          partial: false,
        });
        try {
          const expectedEnd = reopened.audioProperties()?.durationMs;
          const chapters = reopened.getChapters();
          expect(chapters).toHaveLength(2);
          expect(chapters[1].endTimeMs).toStrictEqual(expectedEnd);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dst).catch(() => {});
      }
    });
  }
});

describe("buffer handle native size query", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] save() succeeds and getFileBuffer() returns the rendered bytes`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = await bytesAt(MP3);
      const file = await tl.open(source, { partial: false });
      try {
        const internal = file as unknown as { handle: WasmFileHandle };
        expect(internal.handle.getBufferSize()).toStrictEqual(source.length);
        file.tag().setTitle("Native Size Query");
        expect(file.save()).toStrictEqual(true);
        const rendered = file.getFileBuffer();
        expect(rendered.length).toStrictEqual(internal.handle.getBufferSize());
        const reopened = await tl.open(rendered, { partial: false });
        try {
          expect(reopened.tag().title).toStrictEqual("Native Size Query");
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    });
  }
});

describe.skipIf(process.platform === "win32")("publication permissions", () => {
  it("preserves the source mode and creates new files quietly", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-mode-"));
    const src = join(dir, "src.mp3");
    const created = join(dir, "new.mp3");
    await writeFile(src, await bytesAt(MP3));
    await chmod(src, 0o600);
    const file = await tl.open(src, { partial: false });
    try {
      file.tag().setTitle("Mode Preserved");
      await file.saveToFile();
      expect((await stat(src)).mode & 0o777).toStrictEqual(0o600);
      file.tag().setTitle("New Destination");
      await file.saveToFile(created);
      expect((await stat(created)).mode & 0o777).toStrictEqual(0o600);
    } finally {
      file.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("partial save-as baseline", () => {
  it("[emscripten] does not resurrect ID3v1 and keeps save() on the source", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const src = await createTempFile(".mp3");
    const a = await createTempFile(".mp3");
    const b = await createTempFile(".mp3");
    await writeFile(src, withId3v1(await bytesAt(MP3)));
    const file = await tl.open(src, WINDOWS);
    try {
      expectThrows(
        () => file.getFileBuffer(),
        "INVALID_ARGUMENT",
        "the start and the end",
      );
      file.tag().setTitle("Removed V1");
      await file.saveToFile(a, { id3v1: "remove" });
      expect(hasId3v1(await bytesAt(a))).toStrictEqual(false);
      await file.saveToFile(b, { id3v1: "keep" });
      expect(hasId3v1(await bytesAt(b))).toStrictEqual(false);
      file.tag().setTitle("Source Updated");
      expect(file.save()).toStrictEqual(true);
    } finally {
      file.dispose();
    }
    try {
      expect(await titleAt("emscripten", src)).toStrictEqual("Source Updated");
    } finally {
      await rm(src).catch(() => {});
      await rm(a).catch(() => {});
      await rm(b).catch(() => {});
    }
  });
});

describe("partial edits during an async save", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] keeps an edit made while publication is suspended`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dst = await createTempFile(".mp3");
      const dst2 = await createTempFile(".mp3");
      const source = new File([await bytesAt(MP3)], "src.mp3");
      const originalArrayBuffer = source.arrayBuffer.bind(source);
      const gate = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      source.arrayBuffer = async () => {
        const bytes = await originalArrayBuffer();
        started.resolve();
        await gate.promise;
        return bytes;
      };
      const file = await tl.open(source, WINDOWS);
      try {
        expectThrows(
          () => file.getFileBuffer(),
          "INVALID_ARGUMENT",
          "the start and the end",
        );
        file.tag().setTitle("Batch Title");
        const pending = file.saveToFile(dst);
        await started.promise;
        file.tag().setArtist("Late Artist");
        gate.resolve();
        await pending;
        expect(file.tag().title).toStrictEqual("Batch Title");
        expect(file.tag().artist).toStrictEqual("Late Artist");
        await file.saveToFile(dst2);
      } finally {
        file.dispose();
      }
      try {
        const second = await tl.open(await bytesAt(dst2), {
          partial: false,
        });
        try {
          expect(second.tag().title).toStrictEqual("Batch Title");
          expect(second.tag().artist).toStrictEqual("Late Artist");
        } finally {
          second.dispose();
        }
      } finally {
        await rm(dst).catch(() => {});
        await rm(dst2).catch(() => {});
      }
    });

    it(`[${backend}] keeps edits made while the save is in flight`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dst = await createTempFile(".mp3");
      const dst2 = await createTempFile(".mp3");
      const file = await tl.open(
        new File([await bytesAt(MP3)], "src.mp3"),
        WINDOWS,
      );
      try {
        expectThrows(
          () => file.getFileBuffer(),
          "INVALID_ARGUMENT",
          "the start and the end",
        );
        file.tag().setTitle("First");
        const pending = file.saveToFile(dst);
        file.tag().setArtist("Second");
        await pending;
        expect(file.tag().title).toStrictEqual("First");
        expect(file.tag().artist).toStrictEqual("Second");
        await file.saveToFile(dst2);
      } finally {
        file.dispose();
      }
      try {
        const reopened = await tl.open(await bytesAt(dst2), {
          partial: false,
        });
        try {
          expect(reopened.tag().title).toStrictEqual("First");
          expect(reopened.tag().artist).toStrictEqual("Second");
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dst).catch(() => {});
        await rm(dst2).catch(() => {});
      }
    });
  }
});

// Keep the hard-link import covered by a direct full-handle publication
// check: linked inodes are written through, never split by rename.
describe.skipIf(process.platform === "win32")("hard link publication", () => {
  it("rejects a hard link added during publication", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-link-race-"));
    const src = join(dir, "src.mp3");
    const alias = join(dir, "alias.mp3");
    const original = await bytesAt(MP3);
    await writeFile(src, original);
    const file = await tl.open(src, { partial: false });
    try {
      file.tag().setTitle("Link Race");
      const fs = getNodeFsSync() as unknown as PatchableNodeFs;
      const originalFsync = fs.fsyncSync;
      let linked = false;
      fs.fsyncSync = (fd: number) => {
        originalFsync(fd);
        if (!linked) {
          linked = true;
          linkSync(src, alias);
        }
      };
      try {
        await expectRejects(
          () => file.saveToFile(),
          "FILE_CHANGED",
          "hard link",
        );
      } finally {
        fs.fsyncSync = originalFsync;
      }
      expect(linked).toStrictEqual(true);
      expect(file.isValid()).toStrictEqual(false);
      expect(await bytesAt(src)).toStrictEqual(original);
      expect((await stat(alias)).ino).toStrictEqual((await stat(src)).ino);
    } finally {
      file.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes through a verified descriptor for hard links", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-link-verified-"));
    const src = join(dir, "src.mp3");
    const alias = join(dir, "alias.mp3");
    await writeFile(src, await bytesAt(MP3));
    await link(src, alias);
    const ino = (await stat(src)).ino;
    const file = await tl.open(src, { partial: false });
    try {
      file.tag().setTitle("Verified Descriptor");
      await file.saveToFile();
    } finally {
      file.dispose();
    }
    try {
      expect((await stat(src)).ino).toStrictEqual(ino);
      expect((await stat(alias)).ino).toStrictEqual(ino);
      expect(await titleAt("wasi", src)).toStrictEqual("Verified Descriptor");
      expect(await titleAt("wasi", alias)).toStrictEqual("Verified Descriptor");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[wasi] writes through a hard-linked destination on sync save()", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-link-sync-"));
    const src = join(dir, "src.mp3");
    const alias = join(dir, "alias.mp3");
    await writeFile(src, await bytesAt(MP3));
    await link(src, alias);
    const ino = (await stat(src)).ino;
    const file = await tl.open(src);
    try {
      file.tag().setTitle("Sync Through Link");
      expect(file.save()).toStrictEqual(true);
    } finally {
      file.dispose();
    }
    try {
      expect((await stat(src)).ino).toStrictEqual(ino);
      expect((await stat(alias)).ino).toStrictEqual(ino);
      expect(await titleAt("wasi", alias)).toStrictEqual("Sync Through Link");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a hard-link count change before write-through reaches the inode", async () => {
    for (const change of ["added", "removed"] as const) {
      const dir = await mkdtemp(join(tmpdir(), "taglib-link-count-"));
      const src = join(dir, "src.mp3");
      const alias = join(dir, "alias.mp3");
      const extra = join(dir, "extra.mp3");
      const original = await bytesAt(MP3);
      await writeFile(src, original);
      await link(src, alias);
      const expected = resolveFileIdentity(src);
      expect(expected).toBeDefined();
      const resolvedSrc = resolveRealPath(src);
      const fs = getNodeFsSync() as unknown as PatchableNodeFs;
      const originalStat = fs.statSync;
      let stats = 0;
      fs.statSync = (path: string) => {
        if (path === src || path === resolvedSrc) {
          stats += 1;
          if (stats === 2) {
            if (change === "added") linkSync(src, extra);
            else rmSync(alias);
          }
        }
        return originalStat(path);
      };
      try {
        expectThrows(
          () =>
            commitBytesSync(src, Uint8Array.from([9, 9, 9]), {
              kind: "existing",
              identity: expected!,
            }),
          "FILE_CHANGED",
          "hard link",
        );
        expect(await bytesAt(src)).toStrictEqual(original);
      } finally {
        fs.statSync = originalStat;
        await rm(alias).catch(() => {});
        await rm(extra).catch(() => {});
        await rm(src).catch(() => {});
        await rm(dir).catch(() => {});
      }
    }
  });

  it("[wasi] writes through a hard-linked destination", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    const dir = await mkdtemp(join(tmpdir(), "taglib-link-"));
    const src = join(dir, "src.mp3");
    const alias = join(dir, "alias.mp3");
    await writeFile(src, await bytesAt(MP3));
    await link(src, alias);
    const ino = (await stat(src)).ino;
    const file = await tl.open(src, { partial: false });
    try {
      file.tag().setTitle("Through Link");
      await file.saveToFile();
    } finally {
      file.dispose();
    }
    try {
      expect((await stat(src)).ino).toStrictEqual(ino);
      expect((await stat(alias)).ino).toStrictEqual(ino);
      expect(await titleAt("wasi", alias)).toStrictEqual("Through Link");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

type PatchableNodeFs = {
  fsyncSync: (fd: number) => void;
  openSync: (path: string, flags: string, mode?: number) => number;
  renameSync: (from: string, to: string) => void;
  linkSync: (from: string, to: string) => void;
  statSync: (path: string) => unknown;
  realpathSync: ((path: string) => string) & {
    native?: (path: string) => string;
  };
};

describe("synchronous publication commit", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects a destination replaced between verification and rename`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-replace-race-"));
      const src = join(dir, "src.mp3");
      const original = await bytesAt(MP3);
      const replacement = await bytesAt(FLAC);
      await writeFile(src, original);
      const file = await tl.open(src, { partial: false });
      const fs = getNodeFsSync() as unknown as PatchableNodeFs;
      const originalRealpath = fs.realpathSync;
      const originalNative = originalRealpath.native;
      let calls = 0;
      const replaceOnSecond = (path: string): void => {
        if (path !== src) return;
        calls += 1;
        if (calls === 2) writeFileSync(src, replacement);
      };
      const wrapped = ((path: string) => {
        const out = originalRealpath(path);
        replaceOnSecond(path);
        return out;
      }) as PatchableNodeFs["realpathSync"];
      if (originalNative !== undefined) {
        wrapped.native = (path: string) => {
          const out = originalNative(path);
          replaceOnSecond(path);
          return out;
        };
      }
      fs.realpathSync = wrapped;
      try {
        file.tag().setTitle("Must Not Commit");
        expectThrows(
          () => file.save(),
          "FILE_CHANGED",
          "changed before the save was finished",
        );
        expect(calls).toStrictEqual(2);
      } finally {
        fs.realpathSync = originalRealpath;
        file.dispose();
      }
      try {
        expect(await bytesAt(src)).toStrictEqual(replacement);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === "win32")(
      `[${backend}] adopts a mode restriction applied during synchronous publication`,
      async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-mode-race-sync-"));
        const src = join(dir, "src.mp3");
        await writeFile(src, await bytesAt(MP3));
        const file = await tl.open(src, { partial: false });
        const fs = getNodeFsSync() as unknown as PatchableNodeFs;
        const originalFsync = fs.fsyncSync;
        let changed = false;
        fs.fsyncSync = (fd: number) => {
          originalFsync(fd);
          if (!changed) {
            changed = true;
            chmodSync(src, 0o600);
          }
        };
        try {
          file.tag().setTitle("Mode Race Sync");
          expect(file.save()).toStrictEqual(true);
          expect(changed).toStrictEqual(true);
        } finally {
          fs.fsyncSync = originalFsync;
          file.dispose();
        }
        try {
          expect((await stat(src)).mode & 0o777).toStrictEqual(0o600);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      `[${backend}] adopts a mode restriction applied during async saveToFile`,
      async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-mode-race-async-"));
        const src = join(dir, "src.mp3");
        await writeFile(src, await bytesAt(MP3));
        const file = await tl.open(src, { partial: false });
        const fs = getNodeFsSync() as unknown as PatchableNodeFs;
        const originalFsync = fs.fsyncSync;
        let changed = false;
        fs.fsyncSync = (fd: number) => {
          originalFsync(fd);
          if (!changed) {
            changed = true;
            chmodSync(src, 0o600);
          }
        };
        try {
          file.tag().setTitle("Mode Race Async");
          await file.saveToFile();
          expect(changed).toStrictEqual(true);
        } finally {
          fs.fsyncSync = originalFsync;
          file.dispose();
        }
        try {
          expect((await stat(src)).mode & 0o777).toStrictEqual(0o600);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      `[${backend}] refuses an absent destination that appears at the no-replace publish link`,
      async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-absent-link-race-"));
        const target = join(dir, "out.mp3");
        const appeared = await bytesAt(MP3);
        const file = await tl.open(await bytesAt(MP3), { partial: false });
        const fs = getNodeFsSync() as unknown as PatchableNodeFs;
        const originalLink = fs.linkSync;
        let injected = false;
        fs.linkSync = (from: string, to: string) => {
          if (!injected) {
            injected = true;
            writeFileSync(target, appeared);
          }
          originalLink(from, to);
        };
        try {
          file.tag().setTitle("Must Not Overwrite");
          await expectRejects(
            () => file.saveToFile(target),
            "FILE_CHANGED",
            "changed before the save was finished",
          );
          expect(injected).toStrictEqual(true);
        } finally {
          fs.linkSync = originalLink;
          file.dispose();
        }
        try {
          expect(await bytesAt(target)).toStrictEqual(appeared);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    );

    it(`[${backend}] rejects an absent destination that appears during async saveToFile`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-absent-race-"));
      const target = join(dir, "out.mp3");
      const appeared = await bytesAt(MP3);
      const file = await tl.open(await bytesAt(MP3), { partial: false });
      const fs = getNodeFsSync() as unknown as PatchableNodeFs;
      const originalFsync = fs.fsyncSync;
      let changed = false;
      fs.fsyncSync = (fd: number) => {
        originalFsync(fd);
        if (!changed) {
          changed = true;
          writeFileSync(target, appeared);
        }
      };
      try {
        file.tag().setTitle("Must Not Overwrite");
        await expectRejects(
          () => file.saveToFile(target),
          "FILE_CHANGED",
          "changed before the save was finished",
        );
        expect(changed).toStrictEqual(true);
      } finally {
        fs.fsyncSync = originalFsync;
        file.dispose();
      }
      try {
        expect(await bytesAt(target)).toStrictEqual(appeared);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  it.skipIf(process.platform === "win32")(
    "rejects a hard-link destination replaced after its descriptor opens",
    async () => {
      for (const backend of BACKENDS) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-link-replaced-"));
        const src = join(dir, "src.mp3");
        const alias = join(dir, "alias.mp3");
        const original = await bytesAt(MP3);
        const replacement = await bytesAt(FLAC);
        await writeFile(src, original);
        await link(src, alias);
        const file = await tl.open(src, { partial: false });
        const fs = getNodeFsSync() as unknown as PatchableNodeFs;
        const originalOpen = fs.openSync;
        const resolvedSrc = resolveRealPath(src);
        let replaced = false;
        fs.openSync = (path: string, flags: string, mode?: number) => {
          const fd = originalOpen(path, flags, mode);
          if (
            !replaced &&
            flags === "r+" &&
            (path === src || path === resolvedSrc)
          ) {
            replaced = true;
            rmSync(src);
            writeFileSync(src, replacement);
          }
          return fd;
        };
        try {
          file.tag().setTitle("Replaced Link Target");
          expectThrows(() => file.save(), "FILE_CHANGED", "lost a hard link");
          expect(replaced).toStrictEqual(true);
          expect(file.isValid()).toStrictEqual(false);
        } finally {
          fs.openSync = originalOpen;
          file.dispose();
        }
        try {
          expect(await bytesAt(alias)).toStrictEqual(original);
          expect(await bytesAt(src)).toStrictEqual(replacement);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "says that a hard-linked file may be half written when the write stops",
    async () => {
      for (const backend of BACKENDS) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-link-stopped-"));
        const src = join(dir, "src.mp3");
        await writeFile(src, await bytesAt(MP3));
        await link(src, join(dir, "alias.mp3"));
        const file = await tl.open(src, { partial: false });
        const fs = getNodeFsSync() as unknown as {
          writeSync: (...args: unknown[]) => number;
        };
        const originalWrite = fs.writeSync;
        const full = Object.assign(new Error("ENOSPC: no space left"), {
          code: "ENOSPC",
        });
        fs.writeSync = () => {
          throw full;
        };
        try {
          file.tag().setTitle("Stopped");
          const error = expectThrows(() => file.save(), "SAVE_FAILED");
          expect(error.cause).toBe(full);
          expect(error.message).not.toContain("Nothing was written");
          expect(file.isValid()).toStrictEqual(false);
        } finally {
          fs.writeSync = originalWrite;
          file.dispose();
          await rm(dir, { recursive: true, force: true });
        }
      }
    },
  );
});
