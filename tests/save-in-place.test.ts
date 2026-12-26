/**
 * @fileoverview A save changes the file itself (owner decision, 2026-12-22): it keeps
 * what belongs to the file and not to its content, needs nothing of the folder, and
 * leaves the file as it was where the disk is full.
 */
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  open as openFile,
  readdir,
  readFile,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { getNodeFsSync } from "../src/utils/node-fs.ts";
import {
  captureDestinationExpectation,
  commitContent,
  contentBytes,
  type ContentRange,
  type FileContent,
} from "../src/utils/publish.ts";
import { TagLibError } from "../src/errors.ts";
import {
  copyCoverArt,
  importCoverArt,
  importPictureWithType,
} from "../src/file-utils/index.ts";
import {
  applyPictures,
  applyTagsToFile,
  clearTags,
  editTagsBatch,
  writeTagsBatch,
} from "../src/simple.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { useSimpleBackend } from "./simple-backend.ts";
import { TEST_PICTURES } from "./test-utils.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const { mp3: MP3 } = FIXTURE_PATH;
const posix = process.platform !== "win32";
const isRoot = process.getuid?.() === 0;

const bytesAt = async (path: string) => new Uint8Array(await readFile(path));

async function inFolder(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "taglib-in-place-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The functions of node:fs that a save writes with, to stand in for a disk. */
type WritingFs = {
  openSync: (path: string, flags: string, mode?: number) => number;
  writeSync: (
    fd: number,
    data: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ) => number;
  fsyncSync: (fd: number) => void;
  closeSync: (fd: number) => void;
  fstatSync: (fd: number, options: unknown) => unknown;
  futimesSync: (fd: number, atime: Date, mtime: Date) => void;
};
const nodeFs = getNodeFsSync() as unknown as WritingFs;

/** Run `run` with `before` called ahead of each write, which it can make fail. */
async function watchingWrites(
  before: (position: number, length: number) => void,
  run: () => Promise<void>,
): Promise<void> {
  const { writeSync } = nodeFs;
  nodeFs.writeSync = (fd, data, offset, length, position) => {
    before(position, length);
    return writeSync(fd, data, offset, length, position);
  };
  try {
    await run();
  } finally {
    nodeFs.writeSync = writeSync;
  }
}

/** Run `run` where `flush` stands in for asking the disk whether it has the data. */
async function withFlush(
  flush: () => void,
  run: () => Promise<void>,
): Promise<void> {
  const { fsyncSync } = nodeFs;
  nodeFs.fsyncSync = flush;
  try {
    await run();
  } finally {
    nodeFs.fsyncSync = fsyncSync;
  }
}

/** Run `run` where closing a file that was written to fails, as on a network drive. */
async function withFailingClose(run: () => Promise<void>): Promise<void> {
  const { writeSync, closeSync } = nodeFs;
  const written = new Set<number>();
  nodeFs.writeSync = (fd, ...rest) => {
    written.add(fd);
    return writeSync(fd, ...rest);
  };
  nodeFs.closeSync = (fd) => {
    closeSync(fd);
    if (written.delete(fd)) throw diskFull();
  };
  try {
    await run();
  } finally {
    Object.assign(nodeFs, { writeSync, closeSync });
  }
}

/** Run `run` where the clock of the file system stands still at `time`, as FAT's can. */
async function atFileTime(time: Date, run: () => Promise<void>): Promise<void> {
  const { writeSync } = nodeFs;
  nodeFs.writeSync = (fd, ...rest) => {
    const wrote = writeSync(fd, ...rest);
    nodeFs.futimesSync(fd, time, time);
    return wrote;
  };
  try {
    await run();
  } finally {
    nodeFs.writeSync = writeSync;
  }
}

/** Run `run` where the system does not describe an open file once it was written. */
async function withoutIdentityAfterWrites(
  run: () => Promise<void>,
): Promise<void> {
  const { fstatSync, writeSync } = nodeFs;
  let written = false;
  nodeFs.writeSync = (...args) => {
    written = true;
    return writeSync(...args);
  };
  nodeFs.fstatSync = (...args) => {
    if (written) throw new Error("EIO: i/o error, fstat");
    return fstatSync(...args);
  };
  try {
    await run();
  } finally {
    Object.assign(nodeFs, { fstatSync, writeSync });
  }
}

const diskFull = () =>
  Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });

/** A name longer than a temporary one beside it could be. */
const LONG_NAME = `${"n".repeat(240)}.mp3`;

for (const backend of BACKENDS) {
  describe(`[${backend}] a save by path`, () => {
    const open = async (path: string, partial = false) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(path, {
        partial,
      });
    const titleAt = async (path: string) => {
      const file = await open(path);
      const { title } = file.tag();
      file.dispose();
      return title;
    };

    /** A song with room for a longer title, so that the file stays as long as it is. */
    const withRoom = async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(await bytesAt(MP3));
      file.tag().setTitle("Room");
      file.save();
      const bytes = file.getFileBuffer().slice();
      file.dispose();
      return bytes;
    };

    it.skipIf(!posix)("keeps what belongs to the file", () =>
      inFolder(async (dir) => {
        for (const partial of [false, true]) {
          const path = join(dir, `${partial}.mp3`);
          await writeFile(path, await bytesAt(MP3));
          await chmod(path, 0o640);
          await utimes(path, new Date(0), new Date(1e12));
          const mac = process.platform === "darwin";
          if (mac)
            execFileSync("xattr", ["-w", "com.example.tag", "red", path]);
          const { ino, mode, birthtimeMs } = await stat(path);
          const file = await open(path, partial);
          file.tag().setTitle("Kept ".repeat(2000));
          await file.saveToFile();
          file.dispose();
          const after = await stat(path);
          expect([after.ino, after.mode, after.birthtimeMs]).toStrictEqual([
            ino,
            mode,
            birthtimeMs,
          ]);
          if (mac) {
            const read = execFileSync("xattr", ["-p", "com.example.tag", path]);
            expect(read.toString().trim()).toBe("red");
          }
        }
        expect(await readdir(dir)).toStrictEqual(["false.mp3", "true.mp3"]);
      }),
    );

    it.skipIf(!posix || isRoot)("needs no access to the folder", () =>
      inFolder(async (dir) => {
        const folder = join(dir, "closed");
        await mkdir(folder);
        const path = join(folder, "song.mp3");
        await writeFile(path, await bytesAt(MP3));
        await chmod(folder, 0o555);
        try {
          const file = await open(path);
          file.tag().setTitle("In a closed folder");
          await file.saveToFile();
          file.dispose();
          expect(await titleAt(path)).toBe("In a closed folder");
        } finally {
          await chmod(folder, 0o755);
        }
      }),
    );

    it.skipIf(!posix || isRoot)("does not write a read-only file", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        const bytes = await bytesAt(MP3);
        await writeFile(path, bytes);
        await chmod(path, 0o444);
        const file = await open(path);
        file.tag().setTitle("Not allowed");
        await expectRejects(() => file.saveToFile(), "PERMISSION_DENIED");
        file.dispose();
        expect(await bytesAt(path)).toStrictEqual(bytes);
      }),
    );

    it("takes a long name, for a file that is there and a new one", () =>
      inFolder(async (dir) => {
        const path = join(dir, LONG_NAME);
        const file = await open(MP3);
        for (const title of ["New", "There"]) {
          file.tag().setTitle(title);
          await file.saveToFile(path);
          expect(await titleAt(path)).toBe(title);
        }
        file.dispose();
      }));

    it("leaves the file as it was where the disk is full", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        const bytes = await bytesAt(MP3);
        await writeFile(path, bytes);
        const file = await open(path);
        file.addPicture({
          mimeType: "image/png",
          data: new Uint8Array(3_000_000).fill(7),
          type: "FrontCover",
        });
        // The disk takes the first megabyte of what the file grows by.
        const written: number[] = [];
        await watchingWrites(
          (position) => {
            written.push(position);
            if (written.length > 1) throw diskFull();
          },
          async () => {
            await expectRejects(() => file.saveToFile(), "IO_FAILED");
          },
        );
        file.dispose();
        expect(written[0]).toBe(bytes.length);
        expect(await bytesAt(path)).toStrictEqual(bytes);
      }));

    it("leaves the open file usable where the new path has no folder", () =>
      inFolder(async (dir) => {
        const file = await open(MP3);
        file.tag().setTitle("Second try");
        await expectRejects(
          () => file.saveToFile(join(dir, "missing", "new.mp3")),
          "FILE_NOT_FOUND",
        );
        await file.saveToFile(join(dir, "new.mp3"));
        file.dispose();
        expect(await titleAt(join(dir, "new.mp3"))).toBe("Second try");
      }));

    it("takes away a new file that could not be finished", () =>
      inFolder(async (dir) => {
        const file = await open(MP3);
        await watchingWrites(
          () => {
            throw diskFull();
          },
          async () => {
            await expectRejects(
              () => file.saveToFile(join(dir, "new.mp3")),
              "IO_FAILED",
            );
          },
        );
        file.dispose();
        expect(await readdir(dir)).toStrictEqual([]);
      }));

    it("does not give an empty file for one that a failed save left behind", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        const bytes = await withRoom();
        await writeFile(path, bytes);
        const file = await open(path);
        file.tag().setTitle("Failed");
        await watchingWrites(
          () => {
            throw diskFull();
          },
          async () => {
            expectThrows(() => file.save(), "SAVE_FAILED");
          },
        );
        expect(file.isValid()).toBe(false);
        expectThrows(() => file.getFileBuffer(), "HANDLE_INVALIDATED");
        file.dispose();
        expect(await bytesAt(path)).toStrictEqual(bytes);
      }));

    // Each target refuses the save in its own way, and the edit goes elsewhere then.
    it("costs no edit where it leaves the file as it was", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        const other = join(dir, "other.mp3");
        const bytes = await bytesAt(MP3);
        const refusing = {
          "read-only": async (file: AudioFile) => {
            await chmod(path, 0o444);
            await expectRejects(() => file.saveToFile(), "PERMISSION_DENIED");
            await chmod(path, 0o644);
          },
          "a folder": async (file: AudioFile) =>
            void (await expectRejects(() => file.saveToFile(dir), TagLibError)),
          "a full disk": async (file: AudioFile) =>
            watchingWrites(
              () => {
                throw diskFull();
              },
              async () => {
                await expectRejects(() => file.saveToFile(), "IO_FAILED");
                await expectRejects(() => file.saveToFile(other), "IO_FAILED");
              },
            ),
        };
        for (const partial of [false, true]) {
          for (const [name, refuse] of Object.entries(refusing)) {
            await writeFile(path, bytes);
            const file = await open(path, partial);
            const title = `${name} ${"long ".repeat(3000)}`;
            file.setProperties({ title: [title] });
            await refuse(file);
            expect(await bytesAt(path), name).toStrictEqual(bytes);
            await file.saveToFile(other);
            await file.saveToFile();
            file.dispose();
            expect(await titleAt(other), name).toBe(title);
            expect(await titleAt(path), name).toBe(title);
            await rm(other);
          }
        }
      }));

    it("does nothing to the open file where the target cannot be opened", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        await writeFile(path, await bytesAt(MP3));
        const file = await open(path);
        file.save({ id3v1: "write" });
        await expectRejects(
          () => file.saveToFile(dir, { id3v1: "remove" }),
          TagLibError,
        );
        const other = join(dir, "other.mp3");
        await file.saveToFile(other);
        file.dispose();
        const id3v1 = (await bytesAt(other)).subarray(-128, -125);
        expect(new TextDecoder().decode(id3v1)).toBe("TAG");
      }));

    it("writes only what differs from the file", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        const audio = new Uint8Array(3_000_000).fill(0x55);
        await writeFile(path, Buffer.concat([await withRoom(), audio]));
        const [a, b, c] = [
          await open(path),
          await open(path),
          await open(path),
        ];
        const before = await stat(path, { bigint: true });
        let written = 0;
        const count = (_: number, length: number) => void (written += length);
        await watchingWrites(count, () => a.saveToFile());
        expect(written).toBe(0);
        expect((await stat(path, { bigint: true })).mtimeNs).toBe(
          before.mtimeNs,
        );
        b.tag().setTitle("Edited");
        await watchingWrites(count, () => b.saveToFile());
        expect(written).toBeGreaterThan(0);
        expect(written).toBeLessThan(10_000);
        c.tag().setTitle("Late");
        await expectRejects(() => c.saveToFile(), "FILE_CHANGED");
        for (const file of [a, b, c]) file.dispose();
        expect(await titleAt(path)).toBe("Edited");
      }));

    // A write can succeed where the disk never takes the data: over blocks that a copy
    // shares (APFS, Btrfs) on a full disk, or on a network drive.
    describe("asks the disk whether it has the data", () => {
      /** Save `title` to a file with room for a short one. Gives the code of the error. */
      async function save(path: string, title: string, flush: () => void) {
        await writeFile(path, await withRoom());
        const file = await open(path);
        file.tag().setTitle(title);
        let code = "saved";
        await withFlush(flush, async () => {
          try {
            await file.saveToFile();
          } catch (error) {
            code = (error as { code: string }).code;
          }
        });
        file.dispose();
        return code;
      }

      it("after the last write", () =>
        inFolder(async (dir) => {
          const path = join(dir, "song.mp3");
          for (const title of ["Short", "Long ".repeat(100_000)]) {
            const calls: string[] = [];
            await watchingWrites(
              () => void calls.push("write"),
              async () => {
                const flush = () => void calls.push("flush");
                expect(await save(path, title, flush)).toBe("saved");
              },
            );
            expect(calls).toContain("write");
            expect(calls.at(-1)).toBe("flush");
          }
        }));

      const refuse = () => {
        throw diskFull();
      };

      it("and fails where it has not", () =>
        inFolder(async (dir) => {
          const path = join(dir, "song.mp3");
          const long = "Long ".repeat(100_000);
          expect(await save(path, long, refuse)).toBe("IO_FAILED");
          expect(await bytesAt(path)).toStrictEqual(await withRoom());
          expect(await save(path, "Short", refuse)).toBe("SAVE_FAILED");
        }));

      // The system shows what was written, and calls it clean, though the disk has it not.
      it.each([
        ["when asked", (run: () => Promise<void>) => withFlush(refuse, run)],
        ["when the file is closed", withFailingClose],
      ])("and writes all of a file again that was refused %s", (_, failing) =>
        inFolder(async (dir) => {
          const path = join(dir, "song.mp3");
          await writeFile(path, await withRoom());
          const attempt = async (
            around: (run: () => Promise<void>) => Promise<void>,
          ) => {
            const calls: [number, number][] = [];
            const file = await open(path);
            file.tag().setTitle("Again");
            await watchingWrites(
              (at, length) => void calls.push([at, at + length]),
              () =>
                around(async () => {
                  await file.saveToFile().catch(() => calls.push([-1, -1]));
                }),
            );
            file.dispose();
            return calls;
          };
          expect((await attempt(failing)).at(-1)).toStrictEqual([-1, -1]);
          const { size } = await stat(path);
          const calls = await attempt((run) => run());
          let end = 0;
          for (const [from, to] of calls.sort(([a], [b]) => a - b)) {
            expect(from).toBeLessThanOrEqual(end);
            end = Math.max(end, to);
          }
          expect(end).toBe(size);
          let flushes = 0;
          const counting = (run: () => Promise<void>) =>
            withFlush(() => void flushes++, run);
          expect([await attempt(counting), flushes]).toStrictEqual([[], 1]);
          expect(await titleAt(path)).toBe("Again");
        }),
      );

      it("and saves where the file system cannot tell", () =>
        inFolder(async (dir) => {
          const path = join(dir, "song.mp3");
          for (const error of [
            Object.assign(new Error("EINVAL: fsync"), { code: "EINVAL" }),
            Object.assign(new Error("ENOTSUP: fsync"), { code: "ENOTSUP" }),
            // What Deno throws on a WebDAV drive of macOS.
            new Error("Inappropriate ioctl for device (os error 25)"),
          ]) {
            const flush = () => {
              throw error;
            };
            expect(await save(path, "Short", flush)).toBe("saved");
            expect(await titleAt(path)).toBe("Short");
          }
        }));
    });

    it("sees the save of another open file within one step of the clock", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        const time = new Date(1e12);
        await writeFile(path, await bytesAt(MP3));
        const first = await open(path);
        first.tag().setTitle("0000");
        await first.saveToFile();
        first.dispose();
        await utimes(path, time, time);
        await atFileTime(time, async () => {
          const { size } = await stat(path);
          const a = await open(path);
          const b = await open(path);
          a.tag().setTitle("AAAA");
          b.tag().setArtist(b.tag().artist.toUpperCase());
          await a.saveToFile();
          const after = await stat(path);
          expect([after.size, after.mtimeMs]).toStrictEqual([size, 1e12]);
          await expectRejects(() => b.saveToFile(), "FILE_CHANGED");
          a.tag().setTitle("AAA2");
          await a.saveToFile();
          a.dispose();
          b.dispose();
        });
        expect(await titleAt(path)).toBe("AAA2");
      }));

    it("sees the save of another open file where the old time is put back", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        await writeFile(path, await withRoom());
        await utimes(path, new Date(1e12), new Date(1e12));
        const a = await open(path);
        const b = await open(path);
        a.tag().setTitle("AAAA");
        b.tag().setTitle("BBBB");
        await a.saveToFile();
        await utimes(path, new Date(1e12), new Date(1e12));
        await expectRejects(() => b.saveToFile(), "FILE_CHANGED");
        a.dispose();
        b.dispose();
        expect(await titleAt(path)).toBe("AAAA");
      }));

    it("sees a save of another open file that stopped partway", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        const time = new Date(1e12);
        await writeFile(path, await withRoom());
        await utimes(path, time, time);
        const a = await open(path);
        const b = await open(path);
        a.tag().setTitle("AAAA");
        b.tag().setTitle("BBBB");
        await watchingWrites(
          () => {
            throw diskFull();
          },
          async () => {
            await expectRejects(() => a.saveToFile(), "SAVE_FAILED");
          },
        );
        await utimes(path, time, time);
        await expectRejects(() => b.saveToFile(), "FILE_CHANGED");
        a.dispose();
        b.dispose();
      }));

    it("keeps a file that was written, where nothing tells which one it is", () =>
      inFolder(async (dir) => {
        const [old, fresh] = [join(dir, "old.mp3"), join(dir, "new.mp3")];
        await writeFile(old, await bytesAt(MP3));
        const file = await open(old);
        file.tag().setTitle("Copied");
        await withoutIdentityAfterWrites(() => file.saveToFile(fresh));
        file.tag().setTitle("In its place");
        await withoutIdentityAfterWrites(async () => {
          const error = await expectRejects(
            () => file.saveToFile(),
            "HANDLE_INVALIDATED",
          );
          expect(error.message).toContain("The file was saved");
        });
        expect(file.isValid()).toBe(false);
        file.dispose();
        expect(await titleAt(fresh)).toBe("Copied");
        expect(await titleAt(old)).toBe("In its place");
      }));

    it("goes on after a save to another file that stopped partway", () =>
      inFolder(async (dir) => {
        const [path, other] = [join(dir, "song.mp3"), join(dir, "other.mp3")];
        for (const partial of [false, true]) {
          await writeFile(path, await bytesAt(MP3));
          // Longer than the copy, so that the first write is one over what it has.
          await writeFile(other, new Uint8Array(3 * (await stat(path)).size));
          const file = await open(path, partial);
          file.tag().setTitle("Second try");
          // The first save runs at once, so the other two note their target together.
          let starts = 0;
          await watchingWrites(
            (position) => {
              if (position === 0 && ++starts === 2) throw diskFull();
            },
            async () => {
              const [first, second, third] = [
                join(dir, `${partial}.mp3`),
                other,
                other,
              ].map((target) => file.saveToFile(target));
              await first;
              await expectRejects(second, "SAVE_FAILED");
              await third;
            },
          );
          expect(file.isValid()).toBe(true);
          file.dispose();
          expect(await titleAt(other)).toBe("Second try");
        }
      }));

    it("saves to a new file again that a queued save was just writing", () =>
      inFolder(async (dir) => {
        const [path, fresh] = [join(dir, "song.mp3"), join(dir, "new.mp3")];
        await writeFile(path, await bytesAt(MP3));
        const file = await open(path);
        file.tag().setTitle("Queued");
        const saves: Promise<void>[] = [];
        let writes = 0;
        await watchingWrites(
          () => {
            // The third is of the second save to the new file, which exists by now.
            if (++writes === 3) saves.push(file.saveToFile(fresh));
          },
          async () => {
            saves.push(
              file.saveToFile(join(dir, "first.mp3")),
              file.saveToFile(fresh, { id3v1: "remove" }),
              file.saveToFile(fresh, { id3v1: "write" }),
            );
            await Promise.all(saves);
            await saves.at(-1);
          },
        );
        expect(saves.length).toBe(4);
        file.dispose();
        expect(await titleAt(fresh)).toBe("Queued");
      }));

    describe("edits asked for at the same time", () => {
      type Edit = readonly [
        name: string,
        run: (song: string, other: string, art: string) => Promise<unknown>,
        shows: string,
      ];
      const edits: Edit[] = [
        ["applyTagsToFile", (p) => applyTagsToFile(p, { title: "T" }), "title"],
        [
          "updateFile",
          async (p) => shared.updateFile(p, { album: "A" }),
          "album",
        ],
        [
          "writeTagsBatch",
          (p) => writeTagsBatch([{ path: p, tags: { comment: "C" } }]),
          "comment",
        ],
        [
          "importPictureWithType",
          (p, _, art) => importPictureWithType(p, art, "BackCover"),
          "BackCover",
        ],
        [
          "importPictureWithType, another type",
          (p, _, art) => importPictureWithType(p, art, "Artist"),
          "Artist",
        ],
      ];
      let shared: TagLib;
      const shown = async (path: string) => {
        const file = await shared.open(await readFile(path));
        try {
          const { title, album, comment } = file.tag();
          return [
            title === "T" && "title",
            album === "A" && "album",
            comment === "C" && "comment",
            ...file.getPictures().map(({ type }) => type),
          ].filter(Boolean);
        } finally {
          file.dispose();
        }
      };
      const start = async (dir: string) => {
        await useSimpleBackend(backend === "emscripten");
        shared = await TagLib.initialize({ forceWasmType: backend });
        const [song, other, art] = ["song.mp3", "other.mp3", "art.png"].map(
          (name) => join(dir, name),
        ) as [string, string, string];
        const clean = await clearTags(await bytesAt(MP3));
        await writeFile(song, await applyPictures(clean, []));
        await writeFile(other, await applyPictures(clean, []));
        await writeFile(art, TEST_PICTURES.frontCover.data);
        return [song, other, art] as const;
      };

      it("all reach the file, whichever two they are", () =>
        inFolder(async (dir) => {
          const lost: string[] = [];
          for (const [first, runFirst, one] of edits) {
            for (const [second, runSecond, two] of edits) {
              const files = await start(await mkdtemp(join(dir, "pair-")));
              const outcomes = await Promise.allSettled([
                runFirst(...files),
                runSecond(...files),
              ]);
              const now = await shown(files[0]);
              if (
                outcomes.some(({ status }) => status === "rejected") ||
                ![one, two].every((name) => now.includes(name))
              )
                lost.push(`${first} and ${second}`);
            }
          }
          expect(lost).toStrictEqual([]);
        }));

      it("give what they give one after the other, also between two files", () =>
        inFolder(async (dir) => {
          const [song, other, art] = await start(dir);
          const copy = join(dir, "copy.mp3");
          await Promise.all([
            importCoverArt(song, art),
            copyCoverArt(song, other),
            applyTagsToFile(other, { title: "T" }),
            shared.copyWithTags(other, copy, { album: "A" }),
            applyTagsToFile(copy, { comment: "C" }),
            importPictureWithType(song, art, "BackCover"),
          ]);
          expect([
            await shown(song),
            await shown(other),
            await shown(copy),
          ]).toStrictEqual([
            ["FrontCover", "BackCover"],
            ["title", "FrontCover"],
            ["title", "album", "comment", "FrontCover"],
          ]);
        }));

      it("copies in both directions end", () =>
        inFolder(async (dir) => {
          const [song, other, art] = await start(dir);
          await importCoverArt(song, art);
          expect(
            await Promise.all([
              copyCoverArt(song, other),
              copyCoverArt(other, song),
              copyCoverArt(song, song),
            ]),
          ).toStrictEqual([1, 1, 1]);
        }));

      it("a batch that is refused as a whole holds up nothing", () =>
        inFolder(async (dir) => {
          const [song] = await start(dir);
          await expect(
            writeTagsBatch([{ path: song }, undefined as never]),
          ).rejects.toThrow(TypeError);
          await applyTagsToFile(song, { title: "T" });
          expect(await shown(song)).toStrictEqual(["title"]);
        }));

      it("a batch that fails has ended for all its files", () =>
        inFolder(async (dir) => {
          const [song, , art] = await start(dir);
          await importCoverArt(song, art);
          await expectRejects(
            () =>
              writeTagsBatch(
                [
                  { path: join(dir, "none.mp3"), tags: { title: "x" } },
                  { path: song, tags: { album: "A" } },
                ],
                { continueOnError: false },
              ),
            TagLibError,
          );
          expect(await shown(song)).toStrictEqual(["album", "FrontCover"]);
        }));

      it("a callback of a batch can edit its own file, which its save then sees", () =>
        inFolder(async (dir) => {
          const [song] = await start(dir);
          const { items } = await editTagsBatch([song], async (file, path) => {
            file.tag().setAlbum("A");
            await applyTagsToFile(path, { title: "T" });
          });
          expect([
            items.map((item) => item.status === "error" && item.error),
            await shown(song),
          ]).toStrictEqual([
            [expect.objectContaining({ code: "FILE_CHANGED" })],
            ["title"],
          ]);
        }));

      it("a callback batch sees a change made between its call and the turn of a file", () =>
        inFolder(async (dir) => {
          const [song, other] = await start(dir);
          const { items } = await editTagsBatch(
            [other, song],
            async (file, path) => {
              if (path === other) await appendFile(song, "changed");
              file.tag().setAlbum("A");
            },
            { concurrency: 1 },
          );
          expect(items.map(({ status }) => status)).toStrictEqual([
            "ok",
            "error",
          ]);
        }));

      it.each([
        ["imports a cover", (path, art) => importCoverArt(path, art)],
        [
          "imports a picture of a type",
          (path, art) => importPictureWithType(path, art, "BackCover"),
        ],
        ["copies a cover to it", (path, _, song) => copyCoverArt(song, path)],
        ["copies its cover", (path, _, song) => copyCoverArt(path, song)],
      ] as [
        string,
        (path: string, art: string, song: string) => Promise<unknown>,
      ][])("one that %s waits for a file that is still being made", (_, edit) =>
        inFolder(async (dir) => {
          const [song, , art] = await start(dir);
          await importCoverArt(song, art);
          const made = join(dir, "made.mp3");
          const tl = await TagLib.initialize({ forceWasmType: backend });
          await Promise.all([
            tl.copyWithTags(song, made, { title: "T" }),
            edit(made, art, song),
          ]);
          expect(await shown(made)).toContain("title");
        }),
      );

      it("a batch takes the list as it is when it is called", () =>
        inFolder(async (dir) => {
          const [song, other] = await start(dir);
          const list = [
            { path: song, tags: { title: "T" } },
            { path: other, tags: { title: "T" } },
          ];
          const running = writeTagsBatch(list, { concurrency: 1 });
          list.length = 0;
          const { items } = await running;
          expect(items.map(({ status }) => status)).toStrictEqual(["ok", "ok"]);
          expect(await shown(other)).toStrictEqual(["title"]);
        }));

      it("one that fails before its turn does not hold up the next", () =>
        inFolder(async (dir) => {
          const [song, , art] = await start(dir);
          const outcomes = await Promise.allSettled([
            importCoverArt(song, join(dir, "none.png")),
            importCoverArt(song, join(dir, "folder.txt")),
            copyCoverArt(join(dir, "none.mp3"), song),
            writeTagsBatch([{ path: song, tags: { title: "T" } }], {
              signal: AbortSignal.abort(),
            }),
            importPictureWithType(song, art, "BackCover"),
          ]);
          expect([
            outcomes.map(({ status }) => status),
            await shown(song),
          ]).toStrictEqual([
            [...Array.from({ length: 4 }, () => "rejected"), "fulfilled"],
            ["BackCover"],
          ]);
        }));
    });

    it("goes on with the next entry of a file whose save in a batch stopped partway", () =>
      inFolder(async (dir) => {
        await useSimpleBackend(backend === "emscripten");
        const path = join(dir, "song.mp3");
        await writeFile(path, await withRoom());
        let isFirst = true;
        await watchingWrites(
          () => {
            if (isFirst) {
              isFirst = false;
              throw diskFull();
            }
          },
          async () => {
            const { items } = await writeTagsBatch([
              { path, tags: { title: "One" } },
              { path, tags: { title: "Two" } },
            ]);
            expect(
              items.map((i) => (i.status === "ok" ? "ok" : i.error.code)),
            ).toStrictEqual(["SAVE_FAILED", "ok"]);
          },
        );
        expect(await titleAt(path)).toBe("Two");
      }));

    it("saves many times through one open file", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        await writeFile(path, await bytesAt(MP3));
        const file = await open(path);
        for (let i = 0; i < 30; i++) {
          file.tag().setTitle(`Save ${i}`);
          file.save();
        }
        const queued = [0, 1, 2].map((i) => {
          file.tag().setTitle(`Queued ${i}`);
          return file.saveToFile();
        });
        await Promise.all(queued);
        file.dispose();
        expect(await titleAt(path)).toBe("Queued 2");
      }));

    it("says that the file may be half written when the write stops later", () =>
      inFolder(async (dir) => {
        const path = join(dir, "song.mp3");
        const { length } = await bytesAt(MP3);
        const full = diskFull();
        for (const partial of [false, true]) {
          await writeFile(path, await bytesAt(MP3));
          const file = await open(path, partial);
          file.tag().setTitle("Stopped ".repeat(500));
          await watchingWrites(
            (position) => {
              if (position < length) throw full;
            },
            async () => {
              const error = await expectRejects(
                () => file.saveToFile(),
                "SAVE_FAILED",
              );
              expect(error.cause).toBe(full);
              expect(error.message).not.toContain("Nothing was written");
              expect(file.isValid()).toBe(false);
            },
          );
          file.dispose();
        }
      }));
  });
}

describe("[wasi] a file that is read and written at the same time", () => {
  /** Edits that make the start and the end of a file longer, shorter, and longer. */
  const TITLES = ["x".repeat(70_000), "short", "y".repeat(5000), "", "z"];

  it("gets the bytes that a save in memory gives, in each format", () =>
    inFolder(async (dir) => {
      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      for (const [name, source] of Object.entries(FIXTURE_PATH)) {
        const path = join(dir, `${name}${extname(source)}`);
        await writeFile(path, await bytesAt(source));
        const byPath = await tl.open(path, { partial: false });
        const inMemory = await tl.open(await bytesAt(source));
        const differs: string[] = [];
        for (const title of TITLES) {
          for (const file of [byPath, inMemory]) {
            file.setProperties({ title: [title], comment: [title, title] });
            file.save();
          }
          const [written, expected] = [
            await bytesAt(path),
            inMemory.getFileBuffer(),
          ];
          if (Buffer.compare(written, expected) !== 0) {
            differs.push(`${title.length}: on disk`);
          }
          if (Buffer.compare(byPath.getFileBuffer(), expected) !== 0) {
            differs.push(`${title.length}: read back`);
          }
        }
        byPath.dispose();
        inMemory.dispose();
        expect([name, differs]).toStrictEqual([name, []]);
      }
    }));

  it("does not write what stays in its place", () =>
    inFolder(async (dir) => {
      const path = join(dir, "song.mp3");
      await writeFile(path, await bytesAt(MP3));
      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      const file = await tl.open(path);
      file.tag().setTitle("Short");
      await file.saveToFile();
      const { size } = await stat(path);
      const saves: number[] = [];
      for (const title of ["Fits in the padding", "Fits in the padding"]) {
        let written = 0;
        file.tag().setTitle(title);
        await watchingWrites(
          (_, length) => {
            written += length;
          },
          () => file.saveToFile(),
        );
        saves.push(written);
      }
      file.dispose();
      expect((await stat(path)).size).toBe(size);
      expect(saves[0]).toBeGreaterThan(0);
      expect(saves[0]).toBeLessThan(size / 2);
      expect(saves[1]).toBe(0);
    }));
});

// The file is sparse, which Windows needs a flag for.
describe.skipIf(!posix)("[wasi] a file over 2 GB", () => {
  it("is edited where it is", () =>
    inFolder(async (dir) => {
      const path = join(dir, "large.flac");
      const size = 2 ** 31 + 5_000_000;
      const start = await bytesAt(FIXTURE_PATH.flac);
      await writeFile(path, start);
      await truncate(path, size);
      await appendFile(path, "the end");
      const taglib = await TagLib.initialize({ forceWasmType: "wasi" });
      const file = await taglib.open(path);
      file.tag().setTitle("Large");
      file.save();
      file.dispose();
      const saved = await taglib.open(path);
      const { title } = saved.tag();
      saved.dispose();
      const disk = await openFile(path);
      const end = new Uint8Array(8);
      await disk.read(end, 0, 8, (await disk.stat()).size - 8);
      await disk.close();
      expect([title, new TextDecoder().decode(end)]).toStrictEqual([
        "Large",
        "\0the end",
      ]);
    }));
});

describe("the order of the writes", () => {
  /** Content that is read from the file while that is written, as on WASI. */
  function contentOver(
    path: string,
    pieces: readonly {
      source?: { from: number; to: number };
      bytes?: number[];
    }[],
  ): FileContent {
    const ranges: ContentRange[] = [];
    const written: { at: number; bytes: Uint8Array }[] = [];
    let size = 0;
    for (const { source, bytes } of pieces) {
      const length =
        source === undefined ? (bytes?.length ?? 0) : source.to - source.from;
      if (length === 0) continue;
      ranges.push({ at: size, length, source: source?.from });
      if (source === undefined) {
        written.push({ at: size, bytes: Uint8Array.from(bytes ?? []) });
      }
      size += length;
    }
    const fs = getNodeFsSync()!;
    return {
      size,
      ranges: () => ranges,
      reader: () => ({
        read,
        [Symbol.dispose]: () => undefined,
      }),
    };
    function read(at: number, length: number): Uint8Array {
      const file = fs.readFileSync(path);
      const out = new Uint8Array(length);
      for (const range of ranges) {
        const from = Math.max(at, range.at);
        const to = Math.min(at + length, range.at + range.length);
        if (from >= to) continue;
        const part =
          range.source === undefined
            ? written
                .find((entry) => entry.at === range.at)!
                .bytes.subarray(from - range.at, to - range.at)
            : file.subarray(
                range.source + from - range.at,
                range.source + to - range.at,
              );
        out.set(part, from - at);
      }
      return out;
    }
  }

  it("holds for what is longer than one part of a write", () =>
    inFolder(async (dir) => {
      const path = join(dir, "file");
      const length = 3_500_000;
      const bytes = Uint8Array.from(
        { length },
        (_, i) => (i * 31 + (i >> 9)) % 251,
      );
      const insert = Array.from({ length: 1000 }, (_, i) => i % 7);
      for (const pieces of [
        // Moves up, moves down, and one after the other.
        [{ bytes: insert }, { source: { from: 0, to: length } }],
        [{ source: { from: 1000, to: length } }],
        [
          { bytes: insert },
          { source: { from: 0, to: 1_700_000 } },
          { source: { from: 1_800_000, to: length } },
        ],
      ]) {
        await writeFile(path, bytes);
        const content = contentOver(path, pieces);
        const expected = contentBytes(content);
        commitContent(path, () => content, {
          expectation: captureDestinationExpectation(path),
        });
        expect(Buffer.compare(await bytesAt(path), expected)).toBe(0);
      }
    }));

  it("never overwrites what is still to be read", () =>
    inFolder(async (dir) => {
      const path = join(dir, "file");
      const pieces = fc.array(
        fc.record({
          skip: fc.nat({ max: 30 }),
          keep: fc.nat({ max: 60 }),
          insert: fc.array(fc.nat({ max: 255 }), { maxLength: 40 }),
        }),
        { minLength: 1, maxLength: 8 },
      );
      await fc.assert(
        // With few values, much of what moves is there already.
        fc.asyncProperty(
          pieces,
          fc.constantFrom(3, 251),
          async (steps, values) => {
            const list: Parameters<typeof contentOver>[1][number][] = [];
            let from = 0;
            for (const { skip, keep, insert } of steps) {
              from += skip;
              list.push(
                { source: { from, to: from + keep } },
                { bytes: insert },
              );
              from += keep;
            }
            const bytes = Uint8Array.from(
              { length: from },
              (_, i) => i % values,
            );
            await writeFile(path, bytes);
            const content = contentOver(path, list);
            const expected = contentBytes(content);
            commitContent(path, () => content, {
              expectation: captureDestinationExpectation(path),
            });
            expect(await bytesAt(path)).toStrictEqual(expected);
          },
        ),
        { numRuns: 1000 }, // A wrong order destroys audio.
      );
    }));
});
