/**
 * Thin-7: recording identity covers readback, not only save. A path-backed
 * handle never returns bytes from a replacement recording, and mediaChecksum
 * uses the same backing authority as getFileBuffer.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { FileOperationError } from "../src/errors.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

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
          FileOperationError,
          "changed since it was opened",
        );
        await expectRejects(
          () => file.mediaChecksum(),
          FileOperationError,
          "changed since it was opened",
        );
        expect(file.tag().title).toStrictEqual("Kiss");
      } finally {
        file.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[wasi] verified cached readback stays owned after the source is replaced", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-identity-"));
    const source = join(dir, "source.mp3");
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    await writeFile(source, original);
    const replacement = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    try {
      const file = await tl.open(source);
      try {
        expect(file.getFileBuffer()).toStrictEqual(original);
        const before = await file.mediaChecksum();
        await writeFile(source, replacement);
        expect(file.getFileBuffer()).toStrictEqual(original);
        expect((await file.mediaChecksum()).hex).toStrictEqual(before.hex);
      } finally {
        file.dispose();
      }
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

  it("[wasi] mediaChecksum prefers complete resident bytes over the source pathname", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-identity-"));
    const source = join(dir, "source.mp3");
    const savedPath = join(dir, "saved.mp3");
    await writeFile(source, new Uint8Array(await readFile(FIXTURE_PATH.mp3)));
    const replacement = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    try {
      const file = await tl.open(source);
      try {
        file.tag().setTitle("Saved Title");
        await file.saveToFile(savedPath);
        const rendered = Uint8Array.from(file.getFileBuffer());
        const before = await file.mediaChecksum();
        await writeFile(source, replacement);
        expect(file.getFileBuffer()).toStrictEqual(rendered);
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
});
