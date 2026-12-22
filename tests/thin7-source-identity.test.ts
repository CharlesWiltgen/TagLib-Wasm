/**
 * Thin-7: recording identity covers readback, not only save. A path-backed
 * handle never returns bytes from a replacement recording, and mediaChecksum
 * uses the same backing authority as getFileBuffer.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const MOD = "lib/taglib/tests/data/test.mod";

describe("recording identity for readback", () => {
  it("[wasi] refuses to read back a path replaced after open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-identity-"));
    const source = join(dir, "source.mp3");
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    await writeFile(source, original);
    const replacement = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    try {
      const file = await tl.open(source);
      try {
        expect(file.tag().title).toStrictEqual("Kiss");
        await writeFile(source, replacement);
        expectThrows(
          () => file.getFileBuffer(),
          "FILE_CHANGED",
          "changed before it was read",
        );
        await expectRejects(
          () => file.mediaChecksum(),
          "FILE_CHANGED",
          "changed before it was read",
        );
        expect(file.tag().title).toStrictEqual("Kiss");
      } finally {
        file.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[wasi] what was read back stays, and the replaced file is not read again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-identity-"));
    const source = join(dir, "source.mp3");
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    await writeFile(source, original);
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    try {
      using file = await tl.open(source);
      const bytes = file.getFileBuffer();
      await writeFile(source, await readFile(FIXTURE_PATH.flac));
      expect(bytes).toStrictEqual(original);
      expectThrows(() => file.getFileBuffer(), "FILE_CHANGED");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[emscripten] getFileBuffer and mediaChecksum use the loaded recording, not a replaced path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-identity-"));
    const source = join(dir, "source.mp3");
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    await writeFile(source, original);
    const replacement = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    try {
      const file = await tl.open(source, { partial: false });
      try {
        const before = await file.mediaChecksum();
        await writeFile(source, replacement);
        expect(file.getFileBuffer()).toStrictEqual(original);
        const after = await file.mediaChecksum();
        expect(after.hex).toStrictEqual(before.hex);
        expect(after.source).toStrictEqual(before.source);
      } finally {
        file.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Some formats have no audio range, and their checksum is that of the whole file.
  it("mediaChecksum describes what a save to another path wrote, on both backends", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-identity-"));
    try {
      const sources = [...Object.values(FIXTURE_PATH), MOD];
      const whole: string[] = [];
      for (const backend of ["wasi", "emscripten"] as const) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        for (const source of sources) {
          const saved = join(dir, `saved${extname(source)}`);
          using file = await tl.open(source, { partial: false });
          file.tag().setTitle("Saved Title");
          await file.saveToFile(saved);
          const checksum = await file.mediaChecksum();
          if (checksum.source === "file") whole.push(source);
          using reopened = await tl.open(saved, { partial: false });
          expect([source, checksum]).toStrictEqual([
            source,
            await reopened.mediaChecksum(),
          ]);
        }
      }
      expect(whole.length).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
