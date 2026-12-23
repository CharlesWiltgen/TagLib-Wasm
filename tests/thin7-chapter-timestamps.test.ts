/**
 * Thin-7: chapter timestamps acquire one transport representation on both
 * backends before reaching the native chapter API (rounded to integer ms and
 * clamped to non-negative, matching SYLT/ETCO wire times).
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

describe("chapter timestamp normalization parity", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rounds and clamps fractional chapter times on MP3`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      let saved: Uint8Array;
      try {
        file.setChapters([
          { startTimeMs: -5.4, endTimeMs: 500.4, title: "Clamped" },
          { startTimeMs: 1000.6, endTimeMs: 2000.4, title: "A" },
          { startTimeMs: 3000.5, title: "B" },
        ]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        const chapters = reopened.getChapters();
        expect(chapters.map((c) => c.startTimeMs)).toStrictEqual([
          0, 1001, 3001,
        ]);
        expect(chapters.map((c) => c.title)).toStrictEqual([
          "Clamped",
          "A",
          "B",
        ]);
        expect(chapters[0].endTimeMs).toStrictEqual(500);
        expect(chapters[1].endTimeMs).toStrictEqual(2000);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] rounds fractional chapter times on MP4`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let saved: Uint8Array;
      try {
        file.setChapters([
          { startTimeMs: 1000.6, title: "A" },
          { startTimeMs: 3000.5, title: "B" },
        ]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(reopened.getChapters().map((c) => c.startTimeMs)).toStrictEqual([
          1001, 3001,
        ]);
      } finally {
        reopened.dispose();
      }
    });
  }
});
