/**
 * Thin-8: getFileBuffer() returns independent copies backed by a private
 * generation. Caller mutation and ArrayBuffer transfer must not corrupt the
 * handle's bytes or its mediaChecksum().
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";

const MP3 = "tests/test-files/mp3/kiss-snippet.mp3";

describe("getFileBuffer independent copies", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    it(`[${backend}] mutating and transferring a returned buffer leaves the handle intact`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(MP3));
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin8-buffer-"));
      const path = join(dir, "source.mp3");
      await writeFile(path, original);
      try {
        const file = await tl.open(path);
        try {
          const baseline = await file.mediaChecksum();
          const first = file.getFileBuffer();
          expect(first).toStrictEqual(original);
          const expected = first.slice();
          first[0] ^= 0xff;
          expect(
            file.getFileBuffer(),
            "caller mutation must not alter the handle's bytes",
          ).toStrictEqual(expected);
          expect(
            (await file.mediaChecksum()).hex,
            "caller mutation must not move the checksum",
          ).toStrictEqual(baseline.hex);

          const transferable = file.getFileBuffer();
          const moved = structuredClone(transferable, {
            transfer: [transferable.buffer],
          });
          expect(
            transferable.byteLength,
            "the caller's buffer is detached by transfer",
          ).toStrictEqual(0);
          expect(
            file.getFileBuffer().length,
            "detaching the returned buffer must not empty the cache",
          ).toStrictEqual(expected.length);
          expect(file.getFileBuffer()).toStrictEqual(expected);
          expect(moved.length).toStrictEqual(expected.length);
          expect((await file.mediaChecksum()).hex).toStrictEqual(baseline.hex);
        } finally {
          file.dispose();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] buffer-opened handles also return independent copies`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(MP3));
      const file = await tl.open(original.slice());
      try {
        const baseline = await file.mediaChecksum();
        const first = file.getFileBuffer();
        const expected = first.slice();
        first.fill(0);
        expect(file.getFileBuffer()).toStrictEqual(expected);
        expect((await file.mediaChecksum()).hex).toStrictEqual(baseline.hex);
        const transferable = file.getFileBuffer();
        structuredClone(transferable, { transfer: [transferable.buffer] });
        expect(transferable.byteLength).toStrictEqual(0);
        expect(file.getFileBuffer()).toStrictEqual(expected);
      } finally {
        file.dispose();
      }
    });
  }
});
