/**
 * @fileoverview Tests for WASI path-based I/O
 *
 * Verifies that the WASI backend reads/writes audio files directly via
 * filesystem syscalls instead of loading entire files into memory.
 */

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  chmod,
  copyFile,
  readFile,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import {
  expectDefined,
  expectRejects,
  expectThrows,
} from "./_assert-helpers.ts";
import { resolve } from "node:path";
import { TagLib } from "../src/index.ts";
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
        "FILE_NOT_FOUND",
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
    // readable after open. The path-backed save detaches through the already
    // open stream (never a fresh path read), so the footer bytes stay readable;
    // publication preserves the source mode, and the 30-byte v1.0 comment
    // keeps its last two bytes (taglib_id3v1_render.h).
    it.skipIf(process.platform === "win32")(
      "save() reads the detached open stream and keeps a v1.0 comment",
      async () => {
        const tmpPath = resolve(TEST_FILES_DIR, "../path-save-unreadable.mp3");
        const taglib = await TagLib.initialize();
        try {
          await writeFile(
            tmpPath,
            withId3v1Comment30(
              new Uint8Array(
                await readFile(resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3")),
              ),
            ),
          );
          const file = await taglib.open(tmpPath);
          try {
            file.tag().setTitle("Must Persist");
            await chmod(tmpPath, 0o200);
            expect(
              () => file.save(),
              "the open stream is still readable",
            ).not.toThrow();
          } finally {
            file.dispose();
          }
          await chmod(tmpPath, 0o600);
          const saved = new Uint8Array(await readFile(tmpPath));
          const footer = saved.subarray(saved.length - 128);
          expect(latin1.decode(footer.subarray(0, 3))).toStrictEqual("TAG");
          expect(
            latin1.decode(footer.subarray(97, 97 + 30)),
            "the footer was read from the open stream, all 30 comment bytes",
          ).toStrictEqual("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123");
          const reopened = await taglib.open(tmpPath);
          try {
            expect(reopened.tag().title).toStrictEqual("Must Persist");
          } finally {
            reopened.dispose();
          }
        } finally {
          await chmod(tmpPath, 0o600).catch(() => undefined);
          await rm(tmpPath, { force: true });
        }
      },
    );

    it("save() keeps a path-opened leading-APEv2 MP3 valid after reparse", async () => {
      const tmpPath = resolve(TEST_FILES_DIR, "../path-save-leading-apev2.mp3");
      const enc = new TextEncoder();
      const raw = new Uint8Array(
        await readFile(resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3")),
      );
      const tagSize = (raw[6] << 21) | (raw[7] << 14) | (raw[8] << 7) | raw[9];
      let audio = raw.subarray(10 + tagSize);
      if (
        latin1.decode(
          audio.subarray(audio.length - 128, audio.length - 125),
        ) === "TAG"
      ) {
        audio = audio.subarray(0, audio.length - 128);
      }
      const body = new Uint8Array(4096);
      const item = new Uint8Array(8 + 5 + 1 + body.length);
      item.set(enc.encode("Title"), 8);
      item.set(body, 14);
      const header = new Uint8Array(32);
      header.set(enc.encode("APETAGEX"), 0);
      const view = new DataView(header.buffer);
      view.setUint32(12, item.length + 32, true);
      view.setUint32(20, 0x80000000, true);
      const front = new Uint8Array(header.length + item.length + header.length);
      front.set(header, 0);
      front.set(item, header.length);
      front.set(header, header.length + item.length);
      await writeFile(tmpPath, new Uint8Array([...front, ...audio]));
      try {
        const taglib = await TagLib.initialize();
        {
          using file = await taglib.open(tmpPath);
          file.setProperty("composer", "Edited");
          expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        }
        const saved = new Uint8Array(await readFile(tmpPath));
        expect(
          Buffer.from(saved).includes(Buffer.from(front)),
          "leading APEv2 block retained",
        ).toStrictEqual(true);
        {
          using file = await taglib.open(tmpPath);
          expect(file.isValid(), "reopened MP3 valid").toStrictEqual(true);
          expect(file.getFormat()).toStrictEqual("MP3");
        }
      } finally {
        await rm(tmpPath, { force: true });
      }
    });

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

  it("a read that fails is told by the call it fails, and by no other", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    const path = resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
    using file = await tl.open(path, { partial: false });
    file.setProperty("title", "First");
    const eio = Object.assign(new Error("EIO: i/o error, read"), {
      code: "EIO",
    });
    const read = vi.spyOn(fs, "readSync").mockImplementation(() => {
      throw eio;
    });
    syncBuiltinESMExports();
    try {
      const error = expectThrows(
        () => file.setRatings([{ rating: 0.5 }]),
        "IO_FAILED",
      );
      expect(error.cause).toBe(eio);
    } finally {
      read.mockRestore();
      syncBuiltinESMExports();
    }
    await expectRejects(
      () => tl.open(new Uint8Array(3000).fill(5)),
      "INVALID_FORMAT",
    );
  });

  // Windows does not make the file sparse.
  it.skipIf(process.platform === "win32")(
    "a file too large for the memory of the module is OUT_OF_MEMORY",
    async () => {
      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      const path = resolve(TEST_FILES_DIR, "test-too-large.mp3");
      await copyFile(resolve(TEST_FILES_DIR, "mp3/kiss-snippet.mp3"), path);
      const size = 2 ** 31 + 1_000_000;
      try {
        await truncate(path, size);
        using file = await tl.open(path, { partial: false });
        file.tag().setTitle("New");
        const error = expectThrows(() => file.save(), "OUT_OF_MEMORY", path);
        expect([
          error.path,
          error.operation,
          fs.statSync(path).size,
        ]).toStrictEqual([path, "save", size]);
      } finally {
        await rm(path, { force: true });
      }
    },
  );
});
