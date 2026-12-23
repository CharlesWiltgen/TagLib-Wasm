/**
 * Thin-4: the scalar tag numeric setters normalize once in the shared public
 * facade so both bindings receive the same value (negative, fractional and
 * out-of-range inputs).
 */

import { withCode } from "./_assert-helpers.ts";
import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

async function openFlac(backend: (typeof BACKENDS)[number]): Promise<{
  tl: TagLib;
  file: AudioFile;
}> {
  const tl = await TagLib.initialize({ forceWasmType: backend });
  const file = await tl.open(new Uint8Array(await readFile(FIXTURE_PATH.flac)));
  return { tl, file };
}

describe("mutable tag numeric coercion", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] negative, fractional and out-of-range year values agree`, async () => {
      const { tl, file } = await openFlac(backend);
      let saved: Uint8Array;
      try {
        file.setProperty("DATE", "2020");
        file.tag().setYear(-1);
        expect(file.tag().year).toStrictEqual(0);
        expect(file.getProperty("DATE")).toBeUndefined();

        file.tag().setYear(2024.9);
        expect(file.tag().year).toStrictEqual(2024);
        expect(file.getProperty("DATE")).toStrictEqual(["2024"]);

        expect(() => file.tag().setYear(2 ** 32)).toThrow(
          withCode("INVALID_ARGUMENT"),
        );
        expect(file.tag().year).toStrictEqual(2024);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(reopened.tag().year).toStrictEqual(2024);
        expect(reopened.getProperty("DATE")).toStrictEqual(["2024"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] negative, fractional and out-of-range track values agree`, async () => {
      const { tl, file } = await openFlac(backend);
      let saved: Uint8Array;
      try {
        file.tag().setTrack(3.9, 12.7);
        expect(file.getProperty("TRACKNUMBER")).toStrictEqual(["3/12"]);

        file.tag().setTrack(-1);
        expect(file.tag().track).toStrictEqual(0);
        expect(file.getProperty("TRACKNUMBER")).toBeUndefined();

        file.tag().setTrack(7.9);
        expect(file.tag().track).toStrictEqual(7);
        expect(file.getProperty("TRACKNUMBER")).toStrictEqual(["7"]);

        expect(() => file.tag().setTrack(2 ** 32)).toThrow(
          withCode("INVALID_ARGUMENT"),
        );
        expect(() => file.tag().setTrack(5, 2 ** 32)).toThrow(
          withCode("INVALID_ARGUMENT"),
        );
        expect(file.getProperty("TRACKNUMBER")).toStrictEqual(["7"]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(reopened.tag().track).toStrictEqual(7);
        expect(reopened.getProperty("TRACKNUMBER")).toStrictEqual(["7"]);
      } finally {
        reopened.dispose();
      }
    });
  }
});
