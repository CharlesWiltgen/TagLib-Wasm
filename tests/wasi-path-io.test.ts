/**
 * @fileoverview Tests for WASI path-based I/O
 *
 * Verifies that the WASI backend reads/writes audio files directly via
 * filesystem syscalls instead of loading entire files into memory.
 */

import { describe, expect, it } from "vite-plus/test";
import { chmod, copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { expectDefined, expectRejects } from "./_assert-helpers.ts";
import { resolve } from "node:path";
import { TagLib } from "../src/index.ts";
import { FileOperationError } from "../src/errors/classes.ts";
import { applyTagsToFile, readTags } from "../src/simple.ts";
import { supportsExnref } from "../src/runtime/detector.ts";

const TEST_FILES_DIR = resolve("tests/test-files");
const WASI_AVAILABLE = supportsExnref();
const latin1 = new TextDecoder("latin1");

/** Append a v1.0 ID3v1 block (30-byte comment, no track byte). */
function withId3v1Comment30(bytes: Uint8Array): Uint8Array {
  let body = bytes;
  if (
    body.length >= 128 &&
    latin1.decode(body.subarray(body.length - 128, body.length - 125)) === "TAG"
  ) {
    body = body.subarray(0, body.length - 128);
  }
  const tag = new Uint8Array(128);
  tag.set(new TextEncoder().encode("TAG"), 0);
  tag.set(new TextEncoder().encode("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123"), 97);
  const out = new Uint8Array(body.length + tag.length);
  out.set(body);
  out.set(tag, body.length);
  return out;
}

describe.skipIf(!WASI_AVAILABLE)("WASI path-based I/O", () => {
  describe("TagLib.open path mode", () => {
    it("opens file by path and reads tags", async () => {
      const taglib = await TagLib.initialize();
      const mp3Path = resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
      using file = await taglib.open(mp3Path);
      expect(file.tag().title).toStrictEqual("Kiss");
      expect(file.tag().artist).toStrictEqual("Prince");
    });

    it("opens file by relative path", async () => {
      const taglib = await TagLib.initialize();
      const absPath = resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
      const relPath = absPath.slice(process.cwd().length + 1);
      using file = await taglib.open(relPath);
      expect(file.tag().title).toStrictEqual("Kiss");
    });

    it("opens an M4A file by path", async () => {
      const taglib = await TagLib.initialize();
      using file = await taglib.open(
        resolve(TEST_FILES_DIR, "mp4/kiss-snippet.m4a"),
      );
      expect(file.tag().title).toStrictEqual("Kiss");
    });

    it("rejects a nonexistent path with the path in the message", async () => {
      const taglib = await TagLib.initialize();
      const missing = resolve(TEST_FILES_DIR, "mp3/does-not-exist.mp3");
      await expectRejects(
        () => taglib.open(missing),
        FileOperationError,
        missing,
      );
    });

    it("returns correct audio properties", async () => {
      const taglib = await TagLib.initialize();
      const mp3Path = resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
      using file = await taglib.open(mp3Path);
      const props = file.audioProperties();
      expectDefined(props);
      expectDefined(props.duration);
      expectDefined(props.bitrate);
      expectDefined(props.sampleRate);
    });

    // POSIX-only provocation: `chmod(0o200)` makes the path writable but not
    // readable, which is how a fresh footer read is made to fail after the
    // save. Windows ignores those bits, so the read succeeds and there is
    // nothing to abort — the guard still runs on Linux and macOS.
    it.skipIf(process.platform === "win32")(
      "save() aborts without writing when the ID3v1 footer cannot be read",
      async () => {
        // The v1.0 comment restore used to read the whole file after the save
        // and write it back with fopen("wb"): a failed read became an empty
        // write. Now the footer is captured with a bounded read BEFORE the
        // save, so an unreadable footer must abort with the file untouched.
        const tmpPath = resolve(TEST_FILES_DIR, "../path-save-unreadable.mp3");
        const taglib = await TagLib.initialize();
        try {
          const seed = withId3v1Comment30(
            new Uint8Array(
              await readFile(resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3")),
            ),
          );
          await writeFile(tmpPath, seed);
          const file = await taglib.open(tmpPath);
          try {
            file.tag().setTitle("Must Not Persist");
            // Writable but not readable: TagLib's already-open read/write fd can
            // still save, while any fresh footer read fails.
            await chmod(tmpPath, 0o200);
            expect(
              () => file.save(),
              "the unreadable footer aborts the save",
            ).toThrow();
          } finally {
            file.dispose();
          }
          await chmod(tmpPath, 0o600);
          expect(
            new Uint8Array(await readFile(tmpPath)),
            "no byte of the file may change",
          ).toStrictEqual(seed);
        } finally {
          await chmod(tmpPath, 0o600).catch(() => undefined);
          await rm(tmpPath, { force: true });
        }
      },
    );

    it("save() writes in-place for path-opened files", async () => {
      const tmpPath = resolve(TEST_FILES_DIR, "../path-save-test.mp3");
      try {
        await copyFile(
          resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3"),
          tmpPath,
        );
        const taglib = await TagLib.initialize();
        {
          using file = await taglib.open(tmpPath);
          file.tag().setTitle("Path Save");
          expect(file.save()).toStrictEqual(true);
        }
        {
          using file = await taglib.open(tmpPath);
          expect(file.tag().title).toStrictEqual("Path Save");
        }
      } finally {
        try {
          await rm(tmpPath);
        } catch {
          /* cleanup */
        }
      }
    });
  });

  describe("Simple API with path mode", () => {
    it("readTags works with file paths", async () => {
      const mp3Path = resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
      const tags = await readTags(mp3Path);
      expect(tags.title?.[0]).toStrictEqual("Kiss");
      expect(tags.artist?.[0]).toStrictEqual("Prince");
    });

    it("applyTagsToFile writes and persists", async () => {
      const tmpPath = resolve(TEST_FILES_DIR, "../simple-path-test.mp3");
      try {
        await copyFile(
          resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3"),
          tmpPath,
        );
        await applyTagsToFile(tmpPath, {
          title: "Simple Path Write",
          artist: "Test",
        });
        const tags = await readTags(tmpPath);
        expect(tags.title?.[0]).toStrictEqual("Simple Path Write");
        expect(tags.artist?.[0]).toStrictEqual("Test");
      } finally {
        try {
          await rm(tmpPath);
        } catch {
          /* cleanup */
        }
      }
    });
  });
});
