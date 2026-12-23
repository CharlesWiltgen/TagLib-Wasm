/**
 * Thin-7: the exact MP4 item API cannot represent `gnre` as a round-tripping
 * string item. It rejects `gnre` on exact reads and writes instead of creating
 * a numeric atom that TagLib folds back into `©gen`.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH, GNRE_GENRE_FIXTURES } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

describe("MP4 exact-item gnre rejection", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects gnre on exact get, set, and remove`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        file.setMP4Item("©gen", "Rock & Roll");
        expectThrows(
          () => file.setMP4Item("gnre", "18"),
          "INVALID_ARGUMENT",
          "gnre",
        );
        expectThrows(
          () => file.removeMP4Item("gnre"),
          "INVALID_ARGUMENT",
          "gnre",
        );
        expectThrows(() => file.getMP4Item("gnre"), "INVALID_ARGUMENT", "gnre");
        expect(file.getMP4Item("©gen")).toStrictEqual("Rock & Roll");
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] gnre-only files keep the property genre API`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(GNRE_GENRE_FIXTURES.only)),
      );
      try {
        expect(file.tag().genre).toStrictEqual("Rock");
        expectThrows(() => file.getMP4Item("gnre"), "INVALID_ARGUMENT", "gnre");
      } finally {
        file.dispose();
      }
    });
  }
});
