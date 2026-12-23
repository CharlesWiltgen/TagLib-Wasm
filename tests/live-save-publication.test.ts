/**
 * Persistence/publication cleanup regressions: full handles save their live
 * object, publication is transactional (symlink realpath, identity version,
 * hard links, permissions), and a save-as resets the live baseline.
 */
import { afterAll, describe, expect, it } from "vite-plus/test";
import { syncBuiltinESMExports } from "node:module";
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
import {
  bytesContent,
  captureDestinationExpectation,
  commitContent,
} from "../src/utils/publish.ts";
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
          "changed before the save was finished",
        );
        expect(await bytesAt(path)).toStrictEqual(replacement);

        file.tag().setTitle("Stale Sync");
        expectThrows(
          () => file.save(),
          "FILE_CHANGED",
          "changed before the save was finished",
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
        "changed before the save was finished",
      );
      await expectRejects(
        () => file.saveToFile(),
        "FILE_CHANGED",
        "changed before the save was finished",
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
        "changed before it was read",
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
          "changed before the save was finished",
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
        "changed before the save was finished",
      );
      expect(await bytesAt(path)).toStrictEqual(withId3v1(original));
    } finally {
      file.dispose();
      await rm(path).catch(() => {});
    }
  });
});

/** Run `run` on a disk that takes nothing more. */
async function onFullDisk(run: () => Promise<unknown>): Promise<void> {
  const fs = getNodeFsSync() as unknown as { writeSync: () => number };
  const { writeSync } = fs;
  fs.writeSync = () => {
    throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
  };
  try {
    await run();
  } finally {
    fs.writeSync = writeSync;
  }
}

describe("publication failure and retry", () => {
  for (const backend of BACKENDS) {
    // A full disk leaves the files as they were, so the edits wait for another place.
    const opened = {
      "in full": async (tl: TagLib) =>
        tl.open(withId3v1(await bytesAt(MP3)), { partial: false }),
      "in part": async (tl: TagLib) =>
        tl.open(
          new File([new Uint8Array(withId3v1(await bytesAt(MP3)))], "src.mp3"),
          WINDOWS,
        ),
    };
    for (const [how, open] of Object.entries(opened)) {
      it(`[${backend}] keeps the edits of a file opened ${how} after a full disk`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-full-disk-"));
        const [bad, good] = [join(dir, "bad.mp3"), join(dir, "good.mp3")];
        const file = await open(tl);
        try {
          file.addPicture(TEST_PICTURES.frontCover);
          file.tag().setTitle("Kept");
          const options = { id3v1: "remove" } as const;
          await onFullDisk(async () => {
            const saves = [bad, bad].map((path) =>
              expectRejects(() => file.saveToFile(path, options), "IO_FAILED"),
            );
            await Promise.all(saves);
          });
          await expectRejects(() => stat(bad), Error);
          await file.saveToFile(good, options);
          const bytes = await bytesAt(good);
          using saved = await tl.open(bytes, { partial: false });
          expect([
            saved.getPictures().map(({ data }) => data),
            saved.tag().title,
            new TextDecoder().decode(bytes.subarray(-128, -125)) === "TAG",
          ]).toStrictEqual([[TEST_PICTURES.frontCover.data], "Kept", false]);
        } finally {
          file.dispose();
          await rm(dir, { recursive: true, force: true });
        }
      });
    }
  }
});

type NodeCalls = {
  openSync: (path: string, flags: string) => number;
  closeSync: (fd: number) => void;
  fstatSync: (fd: number, options?: { bigint: true }) => unknown;
  ftruncateSync: (fd: number, size: number) => void;
  readSync: (...args: [number, Uint8Array, number, number, number]) => number;
  writeSync: (...args: [number, Uint8Array, number, number, number]) => number;
};

/** Run `run` with some calls of the file system replaced, given the real ones. */
async function withCalls(
  replace: (real: NodeCalls) => Partial<NodeCalls>,
  run: () => Promise<unknown>,
): Promise<void> {
  const fs = getNodeFsSync() as unknown as NodeCalls;
  const { openSync, closeSync, readSync, writeSync } = fs;
  const { fstatSync, ftruncateSync } = fs;
  const real = {
    openSync,
    closeSync,
    readSync,
    writeSync,
    fstatSync,
    ftruncateSync,
  };
  // The files of the C++ code come from an import, which has to see it as well.
  const use = (calls: Partial<NodeCalls>) => {
    Object.assign(fs, calls);
    syncBuiltinESMExports();
  };
  use(replace(real));
  try {
    await run();
  } finally {
    use(real);
  }
}

describe("a file system that does a part, or fails late", () => {
  for (const backend of BACKENDS) {
    const inFolder = async (
      run: (dir: string, src: string, tl: TagLib) => Promise<void>,
    ) => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-calls-"));
      const src = join(dir, "src.mp3");
      await writeFile(src, await bytesAt(MP3));
      try {
        await run(
          dir,
          src,
          await TagLib.initialize({ forceWasmType: backend }),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    };

    it(`[${backend}] goes on after a read or a write of only a part`, () =>
      inFolder(async (dir, src, tl) => {
        const [whole, inParts] = [join(dir, "whole.mp3"), join(dir, "p.mp3")];
        const saveTwice = async (path: string) => {
          using file = await tl.open(src);
          for (const title of ["Part ".repeat(3000), "Short"]) {
            file.tag().setTitle(title);
            await file.saveToFile(path);
          }
        };
        await saveTwice(whole);
        await withCalls(
          ({ readSync, writeSync }) => ({
            readSync: (fd, data, offset, length, at) =>
              readSync(fd, data, offset, Math.min(length, 1000), at),
            writeSync: (fd, data, offset, length, at) =>
              writeSync(fd, data, offset, Math.min(length, 1000), at),
          }),
          () => saveTwice(inParts),
        );
        expect(await bytesAt(inParts)).toStrictEqual(await bytesAt(whole));
      }));

    it(`[${backend}] does not call a save done whose file could not be closed`, () =>
      inFolder(async (_dir, src, tl) => {
        using file = await tl.open(src, { partial: false });
        file.tag().setTitle("Unsure");
        await withCalls(
          ({ openSync, closeSync }) => {
            let written: number | undefined;
            return {
              openSync(path, flags) {
                const fd = openSync(path, flags);
                if (flags === "r+") written = fd;
                return fd;
              },
              closeSync(fd) {
                closeSync(fd);
                if (fd === written) throw new Error("EIO: i/o error, close");
              },
            };
          },
          () => expectRejects(() => file.saveToFile(), "SAVE_FAILED"),
        );
        expect(file.isValid()).toBe(false);
      }));

    it(`[${backend}] closes its files after an error, and says where one could not be cut back`, () =>
      inFolder(async (_dir, src, tl) => {
        const original = await bytesAt(src);
        for (const canCut of [true, false]) {
          using file = await tl.open(src, { partial: false });
          file.tag().setTitle("Long ".repeat(100_000));
          const opened = new Set<number>();
          await withCalls(
            ({ openSync, closeSync, writeSync, ftruncateSync }) => ({
              openSync(path, flags) {
                const fd = openSync(path, flags);
                opened.add(fd);
                return fd;
              },
              closeSync(fd) {
                opened.delete(fd);
                closeSync(fd);
              },
              writeSync(fd, data, offset, length, at) {
                if (at > original.length) throw new Error("ENOSPC");
                return writeSync(fd, data, offset, Math.min(length, 1000), at);
              },
              ftruncateSync(fd, size) {
                if (!canCut) throw new Error("EIO: i/o error, ftruncate");
                ftruncateSync(fd, size);
              },
            }),
            () =>
              expectRejects(
                () => file.saveToFile(),
                canCut ? "IO_FAILED" : "SAVE_FAILED",
              ),
          );
          expect([...opened]).toStrictEqual([]);
          expect(file.isValid()).toBe(canCut);
          if (canCut) expect(await bytesAt(src)).toStrictEqual(original);
        }
      }));

    it(`[${backend}] refuses a folder before the save starts, also where it opens like a file`, () =>
      inFolder(async (dir, src, tl) => {
        using file = await tl.open(src, { partial: false });
        file.save({ id3v1: "write" });
        await withCalls(
          // As on Windows.
          ({ openSync }) => ({
            openSync: (path, flags) =>
              openSync(path, path === dir ? "r" : flags),
          }),
          () =>
            expectRejects(
              () => file.saveToFile(dir, { id3v1: "remove" }),
              "IO_FAILED",
            ),
        );
        const copy = join(dir, "copy.mp3");
        await file.saveToFile(copy);
        const id3v1 = (await bytesAt(copy)).subarray(-128, -125);
        expect(new TextDecoder().decode(id3v1)).toBe("TAG");
      }));

    it(`[${backend}] leaves no new file where the system does not describe it`, () =>
      inFolder(async (dir, src, tl) => {
        using file = await tl.open(src, { partial: false });
        const target = join(dir, "new.mp3");
        for (const failing of [1, 2]) {
          await withCalls(
            ({ openSync, fstatSync }) => {
              let made: number | undefined;
              let calls = 0;
              return {
                openSync(path, flags) {
                  const fd = openSync(path, flags);
                  if (flags === "wx+") made = fd;
                  return fd;
                },
                fstatSync(fd, options) {
                  if (fd === made && ++calls === failing) {
                    throw new Error("EIO: i/o error, fstat");
                  }
                  return fstatSync(fd, options);
                },
              };
            },
            // Once it is written, the identity of the new file is not needed.
            () => file.saveToFile(target).catch(() => {}),
          );
          const isThere = await stat(target).then(
            () => true,
            () => false,
          );
          expect([failing, isThere]).toStrictEqual([failing, failing === 2]);
        }
        expect(file.isValid()).toBe(true);
      }));

    it(`[${backend}] takes away an unfinished file that got another number with its first byte, as on FAT`, () =>
      inFolder(async (dir, src, tl) => {
        using file = await tl.open(src, { partial: false });
        const target = join(dir, "new.mp3");
        await withCalls(
          ({ openSync, fstatSync, writeSync }) => {
            let made: number | undefined;
            let isEmpty = true;
            return {
              openSync(path, flags) {
                const fd = openSync(path, flags);
                if (flags === "wx+") made = fd;
                return fd;
              },
              fstatSync(fd, options) {
                const info = fstatSync(fd, options) as { ino: bigint };
                return fd === made && isEmpty
                  ? Object.assign(info, { ino: info.ino + 1_000_000n })
                  : info;
              },
              writeSync(fd, data, offset, _length, at) {
                if (!isEmpty) throw new Error("ENOSPC");
                isEmpty = false;
                return writeSync(fd, data, offset, 1000, at);
              },
            };
          },
          () => expectRejects(() => file.saveToFile(target), "IO_FAILED"),
        );
        await expectRejects(() => stat(target), Error);
      }));

    // Windows does not let a file take the place of an open one.
    it.skipIf(process.platform === "win32")(
      `[${backend}] leaves a file alone that took the place of an unfinished one`,
      () =>
        inFolder(async (dir, src, tl) => {
          const target = join(dir, "new.mp3");
          const other = enc.encode("the file of another program");
          await writeFile(`${target}.other`, other);
          using file = await tl.open(src);
          await withCalls(
            () => ({
              writeSync() {
                renameSync(`${target}.other`, target);
                throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
              },
            }),
            () => expectRejects(() => file.saveToFile(target), "IO_FAILED"),
          );
          expect(await bytesAt(target)).toStrictEqual(other);
        }),
    );
  }

  it("compares with the whole of what the file has, also after a read of a part", async () => {
    const path = await createTempFile(".bin");
    const wanted = new Uint8Array(100_000);
    await writeFile(path, wanted.slice().fill(1, 50_000));
    await withCalls(
      ({ readSync }) => ({
        readSync: (fd, data, offset, length, at) =>
          readSync(fd, data, offset, Math.min(length, 1000), at),
      }),
      async () =>
        commitContent(path, () => bytesContent(wanted), {
          expectation: captureDestinationExpectation(path),
        }),
    );
    expect(Buffer.compare(await readFile(path), wanted)).toBe(0);
  });

  describe("[wasi] a file that is read where it is", () => {
    const inFolder = async (
      run: (
        dir: string,
        src: string,
        open: () => ReturnType<TagLib["open"]>,
      ) => Promise<void>,
    ) => {
      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      const dir = await mkdtemp(join(tmpdir(), "taglib-source-"));
      const src = join(dir, "src.mp3");
      await writeFile(src, await bytesAt(MP3));
      try {
        await run(dir, src, () => tl.open(src, { partial: false }));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    };
    const readError = () =>
      Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });

    it("gives no copy where it changed while it was copied", () =>
      inFolder(async (dir, src, open) => {
        const original = await bytesAt(src);
        const target = join(dir, "copy.mp3");
        for (const [before, code] of [
          [undefined, "FILE_CHANGED"],
          [new Uint8Array(0), "FILE_CHANGED"],
          [new Uint8Array(1000), "SAVE_FAILED"],
        ] as const) {
          await writeFile(src, original);
          if (before === undefined) await rm(target, { force: true });
          else await writeFile(target, before);
          using file = await open();
          file.tag().setTitle("Mixed");
          let changed = false;
          await withCalls(
            ({ writeSync }) => ({
              writeSync(...args) {
                const isFirst = !changed;
                changed = true;
                if (isFirst) writeFileSync(src, original.subarray(0, 50_000));
                return writeSync(...args);
              },
            }),
            () => expectRejects(() => file.saveToFile(target), code),
          );
          expect(changed).toBe(true);
          const now = await bytesAt(target).catch(() => undefined);
          if (code === "FILE_CHANGED") expect(now).toStrictEqual(before);
        }
      }));

    it("keeps its edits where it was cut short before a copy", () =>
      inFolder(async (dir, src, open) => {
        const original = await bytesAt(src);
        using file = await open();
        file.tag().setTitle("Edited");
        await writeFile(src, original.subarray(0, 1000));
        await expectRejects(
          () => file.saveToFile(join(dir, "copy.mp3")),
          "FILE_CHANGED",
        );
        expect(file.isValid()).toBe(true);
      }));

    it("can be saved after a read for a copy has failed", () =>
      inFolder(async (dir, src, open) => {
        // Longer than one part, so that a part is written before the read fails.
        await writeFile(src, cat(await bytesAt(src), new Uint8Array(3e6)));
        using file = await open();
        file.tag().setTitle("After the error");
        const [bad, good] = [join(dir, "bad.mp3"), join(dir, "good.mp3")];
        await withCalls(
          ({ readSync, writeSync }) => {
            let isCopying = false;
            return {
              writeSync(...args) {
                isCopying = true;
                return writeSync(...args);
              },
              readSync(...args) {
                if (isCopying) throw readError();
                return readSync(...args);
              },
            };
          },
          () => expectRejects(() => file.saveToFile(bad), "IO_FAILED"),
        );
        await expectRejects(() => stat(bad), Error);
        file.tag().setArtist("One more edit");
        await file.saveToFile(good);
        await file.saveToFile();
        for (const path of [good, src]) {
          expect(await titleAt("wasi", path)).toBe("After the error");
        }
      }));

    it("is not usable after a read for the save itself has failed", () =>
      inFolder(async (_dir, src, open) => {
        const original = await bytesAt(src);
        using file = await open();
        file.tag().setTitle("Unread");
        await withCalls(
          () => ({
            readSync() {
              throw readError();
            },
          }),
          () => expectRejects(() => file.saveToFile(), "SAVE_FAILED"),
        );
        expect(file.isValid()).toBe(false);
        expect(await bytesAt(src)).toStrictEqual(original);
      }));

    // Windows does not let go of an open file.
    it.skipIf(process.platform === "win32")(
      "can be saved elsewhere once its path is gone or leads to another file",
      () =>
        inFolder(async (dir, src, open) => {
          const other = await bytesAt(FLAC);
          for (const next of [undefined, other]) {
            await rm(src);
            await writeFile(src, await bytesAt(MP3));
            using file = await open();
            file.tag().setTitle("Still there");
            await rm(src);
            if (next !== undefined) await writeFile(src, next);
            const target = join(dir, "copy.mp3");
            await file.saveToFile(target);
            expect(await titleAt("wasi", target)).toBe("Still there");
            await expectRejects(() => file.saveToFile(), "FILE_CHANGED");
            await writeFile(src, other);
          }
        }),
    );

    it("is copied whole over a file that is there", () =>
      inFolder(async (dir, src, open) => {
        const [fresh, there] = [join(dir, "new.mp3"), join(dir, "old.mp3")];
        await writeFile(there, new Uint8Array((await bytesAt(src)).length));
        using file = await open();
        await file.saveToFile(there);
        await file.saveToFile(fresh);
        expect(await bytesAt(there)).toStrictEqual(await bytesAt(src));
        expect(await bytesAt(fresh)).toStrictEqual(await bytesAt(src));
      }));

    it("gives no bytes where it changed while they were read", () =>
      inFolder(async (_dir, src, open) => {
        const original = await bytesAt(src);
        using file = await open();
        let changed = false;
        await withCalls(
          ({ readSync }) => ({
            readSync(...args) {
              const isFirst = !changed;
              changed = true;
              if (isFirst) writeFileSync(src, new Uint8Array(original.length));
              return readSync(...args);
            },
          }),
          async () =>
            void expectThrows(() => file.getFileBuffer(), "FILE_CHANGED"),
        );
        expect(changed).toBe(true);
        expectThrows(() => file.getFileBuffer(), "FILE_CHANGED");
      }));

    it("says that it was saved where the open file cannot go on", () =>
      inFolder(async (_dir, src, open) => {
        using file = await open();
        file.tag().setTitle("Saved all the same");
        await withCalls(
          ({ closeSync, fstatSync }) => {
            let closed = false;
            return {
              closeSync(fd) {
                closeSync(fd);
                closed = true;
              },
              fstatSync(fd, options) {
                if (closed) throw new Error("EIO: i/o error, fstat");
                return fstatSync(fd, options);
              },
            };
          },
          () =>
            expectRejects(
              () => file.saveToFile(),
              "HANDLE_INVALIDATED",
              "The file was saved",
            ),
        );
        expect(file.isValid()).toBe(false);
        expect(await titleAt("wasi", src)).toBe("Saved all the same");
      }));
  });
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
    for (const backend of BACKENDS) {
      it(`[${backend}] goes on from the file that it wrote, not from what its path names then`, async () => {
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
          const fs = getNodeFsSync() as unknown as PatchableNodeFs;
          const { openSync, closeSync } = fs;
          let written: number | undefined;
          let retargeted = false;
          fs.openSync = (path, flags, mode) => {
            const fd = openSync(path, flags, mode);
            if (flags === "r+") written = fd;
            return fd;
          };
          fs.closeSync = (fd) => {
            closeSync(fd);
            if (fd !== written || retargeted) return;
            retargeted = true;
            rmSync(alias);
            symlinkSync(targetB, alias);
          };
          try {
            await file.saveToFile();
          } finally {
            Object.assign(fs, { openSync, closeSync });
          }
          expect(retargeted).toStrictEqual(true);
          expect(await titleAt(backend, targetA)).toStrictEqual(
            "Publisher Identity",
          );
          expect(await bytesAt(targetB)).toStrictEqual(replacementB);
          expectThrows(
            () => file.save(),
            "FILE_CHANGED",
            "changed before the save was finished",
          );
          await expectRejects(
            () => file.saveToFile(),
            "FILE_CHANGED",
            "changed before the save was finished",
          );
          expect(await bytesAt(targetB)).toStrictEqual(replacementB);
        } finally {
          file.dispose();
          await rm(dir, { recursive: true, force: true });
        }
      });
    }

    for (const backend of BACKENDS) {
      it(`[${backend}] writes nothing where the system does not say which file it is, and keeps the edits`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const dir = await mkdtemp(join(tmpdir(), "taglib-no-identity-"));
        const src = join(dir, "src.mp3");
        const original = await bytesAt(MP3);
        await writeFile(src, original);
        const file = await tl.open(src, { partial: false });
        try {
          file.tag().setTitle("Unverified Identity");
          const fs = getNodeFsSync() as unknown as PatchableNodeFs;
          const { openSync, fstatSync } = fs;
          let written: number | undefined;
          fs.openSync = (path, flags, mode) => {
            const fd = openSync(path, flags, mode);
            if (flags === "r+") written = fd;
            return fd;
          };
          fs.fstatSync = (fd, options) => {
            const info = fstatSync(fd, options);
            return fd === written ? Object.assign(info, { ino: 0n }) : info;
          };
          try {
            await expectRejects(
              () => file.saveToFile(),
              "ENVIRONMENT",
              "identity",
            );
          } finally {
            Object.assign(fs, { openSync, fstatSync });
          }
          expect(await bytesAt(src)).toStrictEqual(original);
          await file.saveToFile();
          expect(await titleAt(backend, src)).toBe("Unverified Identity");
        } finally {
          file.dispose();
          await rm(dir, { recursive: true, force: true });
        }
      });
    }
  },
);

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
        () => commitContent(target, () => bytesContent(bytes), { expectation }),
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
        expectThrows(
          () => captureDestinationExpectation(alias),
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
        () =>
          commitContent(target, () => bytesContent(bytes), {
            expectation: { kind: "absent", resolved: target },
          }),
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
      expectThrows(
        () => captureDestinationExpectation(target),
        "FILE_NOT_FOUND",
        "ENOENT",
      );
      await expectRejects(() => stat(join(dir, "missing")), Error);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "makes a new file in the folder that its path named when the save was called",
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
          await file.saveToFile(target);
        } finally {
          file.dispose();
        }
        expect(moved).toStrictEqual(true);
        expect(await titleAt("emscripten", join(parentA, "out.mp3"))).toBe(
          "Parent Retargeted",
        );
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
  it("keeps the mode of a file, and gives a new one that of any new file", async () => {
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
      const other = join(dir, "other");
      await writeFile(other, "");
      expect((await stat(created)).mode).toStrictEqual(
        (await stat(other)).mode,
      );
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

describe.skipIf(process.platform === "win32")("hard link publication", () => {
  it("changes a file under all its names", async () => {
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
  openSync: (path: string, flags: string, mode?: number) => number;
  closeSync: (fd: number) => void;
  fstatSync: (fd: number, options?: unknown) => Record<string, unknown>;
};

describe("synchronous publication commit", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects a destination replaced right before it is opened for writing`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-replace-race-"));
      const src = join(dir, "src.mp3");
      const original = await bytesAt(MP3);
      const replacement = await bytesAt(FLAC);
      await writeFile(src, original);
      const file = await tl.open(src, { partial: false });
      const fs = getNodeFsSync() as unknown as PatchableNodeFs;
      const { openSync } = fs;
      let replaced = false;
      fs.openSync = (path, flags, mode) => {
        if (flags === "r+") {
          replaced = true;
          writeFileSync(src, replacement);
        }
        return openSync(path, flags, mode);
      };
      try {
        file.tag().setTitle("Must Not Commit");
        expectThrows(
          () => file.save(),
          "FILE_CHANGED",
          "changed before the save was finished",
        );
        expect(replaced).toStrictEqual(true);
      } finally {
        fs.openSync = openSync;
        file.dispose();
      }
      try {
        expect(await bytesAt(src)).toStrictEqual(replacement);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] rejects an absent destination that appears right before it is made`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-absent-race-"));
      const target = join(dir, "out.mp3");
      const appeared = await bytesAt(MP3);
      const file = await tl.open(await bytesAt(MP3), { partial: false });
      const fs = getNodeFsSync() as unknown as PatchableNodeFs;
      const { openSync } = fs;
      let changed = false;
      fs.openSync = (path, flags, mode) => {
        if (flags === "wx+") {
          changed = true;
          writeFileSync(target, appeared);
        }
        return openSync(path, flags, mode);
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
        fs.openSync = openSync;
        file.dispose();
      }
      try {
        expect(await bytesAt(target)).toStrictEqual(appeared);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
