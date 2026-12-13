/**
 * Structured channels live in the per-owner structure: the setters store the
 * requested payload beside the loaded snapshot, and a save diffs the structure
 * rather than re-reading the handle's lossy getters.
 *
 * The two named failures:
 *  1. An MP3 with no existing ID3v2 tag: a rating / SYLT / ETCO write is lost
 *     when the save derives it from the native getters, which require
 *     `hasID3v2Tag()` (the on-disk location), so the rebuild copies nothing.
 *  2. MP4 `mp4ChapterStyle: "both"`: the chapter getter can only report one
 *     representation ("quicktime"), so a getter-derived save deletes the Nero
 *     `chpl` list.
 *
 * The mutation probe then proves the general contract: with every structured
 * getter replaced by a throwing stub, a save-to-file still writes every
 * stored value.
 */

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { FileHandle } from "../src/wasm.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { createTempFile, TEST_PICTURES } from "./test-utils.ts";
import type { SynchronizedLyrics, EventTimingCodes } from "../src/index.ts";

const MP3_PATH = join("tests", "test-files", "mp3", "kiss-snippet.mp3");
const BOTH_CHAPTERS_PATH = join(
  "tests",
  "test-files",
  "mp4",
  "chapters-both.m4a",
);

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

const encoder = new TextEncoder();

/** The fixture bytes with its leading ID3v2 tag sliced off. */
function withoutId3v2(bytes: Uint8Array): Uint8Array {
  if (!(bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33)) {
    return bytes;
  }
  const size = (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
  return bytes.subarray(10 + size);
}

async function openNoId3Mp3(backend: Backend): Promise<AudioFile> {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  return taglib.open(
    withoutId3v2(new Uint8Array(await readFile(MP3_PATH))).slice(),
  );
}

/** The library-owned handle behind an AudioFile (an internal test seam). */
function handleOf(file: AudioFile): FileHandle {
  const internal = file as unknown as { handle: FileHandle };
  return internal.handle;
}

function occurrences(haystack: Uint8Array, needle: Uint8Array): number {
  let found = 0;
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    found++;
  }
  return found;
}

const SYNC_LYRICS: SynchronizedLyrics = {
  language: "eng",
  type: "lyrics",
  timestampFormat: "ms",
  lines: [
    { timeMs: 0, text: "first line" },
    { timeMs: 1000, text: "second line" },
  ],
};

const EVENT_TIMING: EventTimingCodes = {
  timestampFormat: "ms",
  events: [{ timeMs: 0, type: "introStart" }],
};

describe("a fresh MP3's structured writes survive the save", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] POPM/SYLT/ETCO are written when no ID3v2 existed`, async () => {
      const file = await openNoId3Mp3(backend);
      let saved: Uint8Array;
      try {
        file.setRatings([
          { rating: 0.8, email: "test@example.com", counter: 42 },
        ]);
        file.setSynchronizedLyrics([SYNC_LYRICS]);
        file.setEventTimingCodes(EVENT_TIMING);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }

      const reopened = await TagLib.initialize({ forceWasmType: backend }).then(
        (tl) => tl.open(saved),
      );
      try {
        expect(
          reopened.getId3v2Frames("POPM"),
          `${backend}: the requested POPM must be on disk`,
        ).toHaveLength(1);
        expect(
          reopened.getId3v2Frames("SYLT"),
          `${backend}: the requested SYLT must be on disk`,
        ).toHaveLength(1);
        expect(
          reopened.getId3v2Frames("ETCO"),
          `${backend}: the requested ETCO must be on disk`,
        ).toHaveLength(1);
      } finally {
        reopened.dispose();
      }
    });
  }
});

describe("an MP4 'both' chapter write keeps both chapter lists", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] the Nero chpl list survives a both-style save`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(
        new Uint8Array(await readFile(BOTH_CHAPTERS_PATH)),
      );
      let saved: Uint8Array;
      try {
        file.setChapters(
          [
            { startTimeMs: 0, title: "Zero" },
            { startTimeMs: 2000, title: "Two" },
          ],
          { mp4ChapterStyle: "both" },
        );
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }

      const reopened = await taglib.open(saved);
      try {
        expect(
          reopened.getChapters().map((c) => c.title),
          `${backend}: the QuickTime list must survive`,
        ).toStrictEqual(["Zero", "Two"]);
      } finally {
        reopened.dispose();
      }
      expect(
        occurrences(saved, encoder.encode("chpl")),
        `${backend}: the caller asked for the Nero list too`,
      ).toStrictEqual(1);
    });
  }
});

describe("saves write the stored channel, never a handle getter", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] structured writes survive with every getter throwing`, async () => {
      const file = await openNoId3Mp3(backend);
      const handle = handleOf(file);
      file.setRatings([
        { rating: 0.8, email: "probe@example.com", counter: 7 },
      ]);
      file.setSynchronizedLyrics([SYNC_LYRICS]);
      file.setEventTimingCodes(EVENT_TIMING);
      file.addPicture(TEST_PICTURES.frontCover);
      file.setChapters([{ startTimeMs: 0, title: "Probe" }]);
      file.setLyrics([{ text: "probe lyric" }]);

      // The structure is the source of truth. A reconstruction that derives
      // any structured write from the editing handle's read must fail here.
      const getters = [
        "getPictures",
        "getRatings",
        "getChapters",
        "getSynchronizedLyrics",
        "getEventTimingCodes",
        "getBextData",
        "getIxml",
        "getLyrics",
      ] as const;
      for (const getter of getters) {
        (handle as unknown as Record<string, unknown>)[getter] = () => {
          throw new Error(`the save replayed through ${getter}()`);
        };
      }

      const target = await createTempFile(".mp3");
      try {
        await file.saveToFile(target);
      } finally {
        file.dispose();
      }
      const reopened = await TagLib.initialize({
        forceWasmType: backend,
      }).then(async (tl) => tl.open(new Uint8Array(await readFile(target))));
      try {
        expect(
          reopened.getRatings().map((r) => [r.rating, r.email]),
          `${backend}: the captured rating must survive`,
        ).toStrictEqual([[0.8, "probe@example.com"]]);
        expect(
          reopened.getId3v2Frames("SYLT"),
          `${backend}: the captured SYLT must survive`,
        ).toHaveLength(1);
        expect(
          reopened.getId3v2Frames("ETCO"),
          `${backend}: the captured ETCO must survive`,
        ).toHaveLength(1);
        expect(
          reopened.getPictures().map((picture) => picture.description),
          `${backend}: the captured picture must survive`,
        ).toContain(TEST_PICTURES.frontCover.description);
        expect(
          reopened.getChapters().map((chapter) => chapter.title),
          `${backend}: the captured chapters must survive`,
        ).toContain("Probe");
        expect(
          reopened.getLyrics().map((lyric) => lyric.text),
          `${backend}: the captured lyrics must survive`,
        ).toContain("probe lyric");
      } finally {
        reopened.dispose();
        await rm(target).catch(() => {});
      }
    });
  }
});
