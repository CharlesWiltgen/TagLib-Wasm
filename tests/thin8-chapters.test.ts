/**
 * Thin-8 chapter write regressions:
 *  - embedded NUL in an ID3 CHAP element ID rejects the whole list before any
 *    replacement, preserving the existing chapters and timestamps
 *  - non-finite timestamps reject before ordering/inference
 *  - MP4/Nero chapters carry 64-bit millisecond times (not capped at uint32)
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { MetadataError } from "../src/errors.ts";
import { TagLib } from "../src/taglib.ts";
import { expectThrows } from "./_assert-helpers.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const CHAPTER_MP3 = "tests/test-files/mp3/chapters-id3.mp3";
const PLAIN_M4A = "tests/test-files/mp4/kiss-snippet.m4a";

describe("chapter validation and 64-bit bounds", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects an embedded NUL chapter id and preserves existing chapters`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(await readFile(CHAPTER_MP3)));
      try {
        const existing = file.getChapters();
        expect(existing.length > 0).toStrictEqual(true);
        expectThrows(
          () =>
            file.setChapters([
              { startTimeMs: 5000, endTimeMs: 6000, title: "Valid", id: "ok" },
              {
                startTimeMs: 0,
                endTimeMs: 1000,
                title: "Bad",
                id: "a\0b",
              },
            ]),
          MetadataError,
          "NUL",
        );
        expect(
          file.getChapters(),
          "whole-list validation leaves the existing chapters intact",
        ).toStrictEqual(existing);
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        const reopened = await tl.open(saved);
        try {
          expect(reopened.getChapters()).toStrictEqual(existing);
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] rejects non-finite chapter timestamps before ordering and inference`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(await readFile(CHAPTER_MP3)));
      try {
        const existing = file.getChapters();
        expectThrows(
          () =>
            file.setChapters([
              { startTimeMs: 1000, title: "One" },
              { startTimeMs: Number.POSITIVE_INFINITY, title: "Two" },
            ]),
          MetadataError,
          "finite",
        );
        expect(file.getChapters()).toStrictEqual(existing);
        expectThrows(
          () =>
            file.setChapters([
              { startTimeMs: Number.NaN, title: "One" },
              { startTimeMs: 1000, title: "Two" },
            ]),
          MetadataError,
          "finite",
        );
        expect(file.getChapters()).toStrictEqual(existing);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] MP4 Nero chapters carry 64-bit millisecond start times`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(await readFile(PLAIN_M4A)));
      const start = 5_000_123_456;
      try {
        file.setChapters([{ startTimeMs: start, title: "Long" }], {
          mp4ChapterStyle: "nero",
        });
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        const reopened = await tl.open(saved);
        try {
          const chapters = reopened.getChapters();
          expect(chapters.length).toStrictEqual(1);
          expect(chapters[0].startTimeMs).toStrictEqual(start);
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    });
  }
});
