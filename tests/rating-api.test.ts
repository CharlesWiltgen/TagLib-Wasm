/**
 * @fileoverview Tests for Rating API integration
 * Uses buffer mode (Emscripten)
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { expectDefined, expectThrows } from "./_assert-helpers.ts";
import { TagLib } from "../src/taglib.ts";
import { RatingUtils } from "../src/utils/rating.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import type { Rating } from "../src/constants/complex-properties.ts";

// Test file paths
const TEST_FILES = {
  mp3: "tests/test-files/mp3/kiss-snippet.mp3",
  flac: "tests/test-files/flac/kiss-snippet.flac",
  ogg: "tests/test-files/ogg/kiss-snippet.ogg",
  m4a: "tests/test-files/mp4/kiss-snippet.m4a",
  opus: "tests/test-files/opus/kiss-snippet.opus",
};

const WMA = "tests/test-files/wma/kiss-snippet.wma";

/** The number a WMA file has in WM/SharedUserRating, a DWORD (type 3, 4 bytes). */
function sharedUserRating(bytes: Uint8Array): number | undefined {
  const name = Buffer.from("WM/SharedUserRating\0", "utf16le");
  const at = Buffer.from(bytes).indexOf(name);
  if (at < 0) return undefined;
  const value = new DataView(bytes.buffer, bytes.byteOffset + at + name.length);
  expect([value.getUint16(0, true), value.getUint16(2, true)]).toStrictEqual([
    3, 4,
  ]);
  return value.getUint32(4, true);
}

describe("RatingAPI", () => {
  it("getRatings returns empty array for files without ratings", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const audioData = new Uint8Array(await readFile(TEST_FILES.mp3));
    const file = await taglib.open(audioData.buffer);

    const ratings = file.getRatings();
    expectDefined(ratings);
    expect(Array.isArray(ratings)).toStrictEqual(true);

    file.dispose();
  });

  it("setRatings and getRatings roundtrip for MP3", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const audioData = new Uint8Array(await readFile(TEST_FILES.mp3));
    const file = await taglib.open(audioData.buffer);

    // Set a rating
    const testRatings: Rating[] = [
      { rating: 0.8, email: "test@example.com", counter: 42 },
    ];
    file.setRatings(testRatings);

    // Save and verify
    file.save();

    // Get ratings back
    const ratings = file.getRatings();
    expectDefined(ratings);
    expect(ratings.length).toStrictEqual(1);
    // Check rating value (may be slightly different due to POPM 0-255 conversion)
    expect(typeof ratings[0].rating).toStrictEqual("number");
    expect(
      ratings[0].rating >= 0.75 && ratings[0].rating <= 0.85,
    ).toStrictEqual(true);

    file.dispose();
  });

  it("convenience methods getRating/setRating", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const audioData = new Uint8Array(await readFile(TEST_FILES.mp3));
    const file = await taglib.open(audioData.buffer);

    // Set rating using convenience method
    file.setRating(0.6, "user@test.com");
    file.save();

    // Get rating using convenience method
    const rating = file.getRating();
    expectDefined(rating);
    expect(typeof rating).toStrictEqual("number");
    // POPM mapping: 0.6 -> 128 (3 stars) -> 0.6
    expect(rating >= 0.55 && rating <= 0.65).toStrictEqual(true);

    // Branded return: the documented getRating -> RatingUtils pairing must
    // typecheck without a manual normalized() wrap (docs preflight 2026-07-16)
    expect(RatingUtils.toStars(rating)).toStrictEqual(3);

    file.dispose();
  });

  it("multiple ratings", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const audioData = new Uint8Array(await readFile(TEST_FILES.mp3));
    const file = await taglib.open(audioData.buffer);

    // Set multiple ratings
    const testRatings: Rating[] = [
      { rating: 0.4, email: "user1@example.com" },
      { rating: 1.0, email: "user2@example.com" },
    ];
    file.setRatings(testRatings);
    file.save();

    // Get all ratings
    const ratings = file.getRatings();
    expectDefined(ratings);
    // Note: MP3 POPM only stores one rating per email
    expect(ratings.length >= 1).toStrictEqual(true);

    file.dispose();
  });

  it("FLAC format support", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const audioData = new Uint8Array(await readFile(TEST_FILES.flac));
    const file = await taglib.open(audioData.buffer);

    // Set a rating (FLAC uses Vorbis comments with RATING field)
    file.setRating(0.8);
    file.save();

    // Get rating back
    const rating = file.getRating();
    expectDefined(rating);
    expect(typeof rating).toStrictEqual("number");

    file.dispose();
  });

  it("OGG format support", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const audioData = new Uint8Array(await readFile(TEST_FILES.ogg));
    const file = await taglib.open(audioData.buffer);

    // Set a rating (OGG uses Vorbis comments with RATING field)
    file.setRating(0.6);
    file.save();

    // Get rating back
    const rating = file.getRating();
    expectDefined(rating);
    expect(typeof rating).toStrictEqual("number");

    file.dispose();
  });

  it("M4A/MP4 format support", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const audioData = new Uint8Array(await readFile(TEST_FILES.m4a));
    const file = await taglib.open(audioData.buffer);

    // Set a rating (M4A uses the rate atom)
    file.setRating(0.9);
    file.save();

    // Get rating back
    const rating = file.getRating();
    expectDefined(rating);
    expect(typeof rating).toStrictEqual("number");

    file.dispose();
  });

  it("Opus format support", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const audioData = new Uint8Array(await readFile(TEST_FILES.opus));
    const file = await taglib.open(audioData.buffer);

    // Set a rating (Opus uses Vorbis comments with RATING field)
    file.setRating(0.7);
    file.save();

    // Get rating back
    const rating = file.getRating();
    expectDefined(rating);
    expect(typeof rating).toStrictEqual("number");

    file.dispose();
  });
});

// Parity: taglib-86z — the singular getRating/setRating convenience wrappers
// were Emscripten-only. Verify they round-trip through save and land on the
// IDENTICAL value on both backends (POPM is quantized 0-255, so the backends
// must agree exactly rather than land in a loose range).
describe("getRating/setRating cross-backend parity (taglib-86z)", () => {
  it("setRating then getRating round-trips identically on both backends", async () => {
    const results: Record<string, number | undefined> = {};
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await tl.open(
        new Uint8Array(await readFile(TEST_FILES.mp3)),
      );
      seed.setRating(0.8, "user@example.com");
      seed.save();
      const buf = seed.getFileBuffer();
      seed.dispose();

      const reopened = await tl.open(buf);
      results[backend] = reopened.getRating();
      reopened.dispose();
    }
    expectDefined(
      results.wasi,
      "WASI getRating must return a value after a setRating round-trip",
    );
    expect(results.wasi, "getRating must match across backends").toStrictEqual(
      results.emscripten,
    );
  });

  it("refuses a rating that is no number, and keeps the one that is there", async () => {
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using file = await tl.open(
        new Uint8Array(await readFile(TEST_FILES.flac)),
      );
      file.setRating(1);
      for (const value of [undefined, null, "1", Number.NaN]) {
        expectThrows(
          () => file.setRating(value as unknown as number),
          "INVALID_ARGUMENT",
        );
      }
      expect(file.getRating()).toBe(1);
    }
  });

  it("takes a whole play counter of up to 32 bits, and the same rating from somebody else", async () => {
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using file = await tl.open(
        new Uint8Array(await readFile(TEST_FILES.mp3)),
      );
      const most = { rating: 1, email: "a@example.com", counter: 2 ** 32 - 1 };
      file.setRatings([most]);
      for (const counter of [2 ** 32, 1.5, -1, Number.NaN]) {
        expectThrows(
          () => file.setRatings([{ ...most, counter }]),
          "INVALID_ARGUMENT",
          "from 0 to 4294967295",
        );
      }
      expect(file.getRatings()).toStrictEqual([most]);
      file.setRating(1, "b@example.com");
      expect(file.getRatings()).toStrictEqual([
        { rating: 1, email: "b@example.com" },
      ]);
    }
  });

  // Asserts on a REOPENED file: on WASI the saving handle answers from its JS
  // cache, so a same-handle read cannot see what C++ persisted.
  it("persists integral, non-finite and out-of-range ratings clamped to 0..1 on both backends", async () => {
    const cases = [
      { input: 1, expected: 1 },
      { input: 0, expected: 0 },
      { input: Number.POSITIVE_INFINITY, expected: 1 },
      { input: Number.NEGATIVE_INFINITY, expected: 0 },
      { input: 1e9, expected: 1 },
      { input: -1, expected: 0 },
    ] as const;
    const formats = ["mp3", "flac", "ogg", "m4a"] as const;

    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const format of formats) {
        for (const { input, expected } of cases) {
          const file = await tl.open(
            new Uint8Array(await readFile(TEST_FILES[format])),
          );
          file.setRating(input);
          file.save();
          const saved = file.getFileBuffer();
          file.dispose();

          const reopened = await tl.open(saved);
          expect(
            reopened.getRating(),
            `${backend}/${format}: setRating(${String(input)}) must persist as ${expected}`,
          ).toStrictEqual(expected);
          reopened.dispose();
        }
      }
    }
  });
});

const APPLE_RATING = "----:com.apple.iTunes:RATING";
const STARS = [0, 0.2, 0.4, 0.6, 0.8, 1];

// M4A has `rate`, 0 to 100, as Mp3tag and TagLib write it. Releases up to 3.0.3 wrote
// a field of their own, RATING, from 0 to 1.
describe("a rating of an M4A or WMA file", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const edited = async (
      source: Uint8Array | string,
      edit: (file: AudioFile) => unknown,
    ) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const bytes =
        typeof source === "string"
          ? new Uint8Array(await readFile(source))
          : source;
      using file = await tl.open(bytes);
      edit(file);
      file.save();
      return tl.open(file.getFileBuffer());
    };
    const shown = (file: AudioFile) => ({
      rating: file.getRating(),
      property: file.getProperty("RATING"),
      rate: file.getMP4Item("rate"),
      old: file.getMP4Item(APPLE_RATING),
    });

    it(`[${backend}] is stored in rate, and shown from 0 to 1`, async () => {
      for (const stars of STARS) {
        const wanted = {
          rating: stars,
          property: [String(stars)],
          rate: String(Math.round(stars * 100)),
          old: undefined,
        };
        using byMethod = await edited(TEST_FILES.m4a, (f) =>
          f.setRating(stars),
        );
        using byProperty = await edited(TEST_FILES.m4a, (f) =>
          f.setProperty("RATING", String(stars)),
        );
        expect([shown(byMethod), shown(byProperty)]).toStrictEqual([
          wanted,
          wanted,
        ]);
      }
    });

    it(`[${backend}] of an earlier release stays until it is changed`, async () => {
      using old = await edited(TEST_FILES.m4a, (f) =>
        f.setMP4Item(APPLE_RATING, "0.855"),
      );
      const kept = {
        rating: 0.855,
        property: ["0.855"],
        rate: undefined,
        old: "0.855",
      };
      const source = old.getFileBuffer();
      using titled = await edited(source, (f) => {
        f.setProperty("title", "New");
        f.setRating(0.855);
        f.setProperty("RATING", "0.855");
      });
      using changed = await edited(source, (f) => f.setRating(0.4));
      using written = await edited(source, (f) =>
        f.setProperty("RATING", "0.4"),
      );
      using removed = await edited(source, (f) => f.removeProperty("RATING"));
      const now = {
        rating: 0.4,
        property: ["0.4"],
        rate: "40",
        old: undefined,
      };
      const none = {
        rating: undefined,
        property: undefined,
        rate: undefined,
        old: undefined,
      };
      expect([old, titled, changed, written, removed].map(shown)).toStrictEqual(
        [kept, kept, now, now, none],
      );
    });

    it(`[${backend}] that an earlier release stored as a percentage is shown from 0 to 1`, async () => {
      using m4a = await edited(TEST_FILES.m4a, (f) =>
        f.setMP4Item(APPLE_RATING, "80"),
      );
      const wma = Buffer.from(
        (
          await edited(WMA, (f) => f.setProperty("X-RATE", "80"))
        ).getFileBuffer(),
      );
      // Two attributes of one length: only the name is changed.
      const name = wma.indexOf(Buffer.from("X-RATE", "utf16le"));
      wma.write("RATING", name, "utf16le");
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using old = await tl.open(new Uint8Array(wma));
      expect([
        m4a.getProperty("RATING"),
        m4a.getRating(),
        old.getProperty("RATING"),
      ]).toStrictEqual([["0.8"], 0.8, ["0.8"]]);
    });

    // 3.0.3 wrote the property RATING to a field of its own, and left the other one.
    it(`[${backend}] that an earlier release wrote beside another is the one shown`, async () => {
      using m4a = await edited(TEST_FILES.m4a, (f) => {
        f.setMP4Item("rate", "80");
        f.setMP4Item(APPLE_RATING, "0.4");
      });
      const both = { rating: 0.4, property: ["0.4"], rate: "80", old: "0.4" };
      using changed = await edited(m4a.getFileBuffer(), (f) =>
        f.setProperty("RATING", "0.6"),
      );
      const one = {
        rating: 0.6,
        property: ["0.6"],
        rate: "60",
        old: undefined,
      };
      expect([shown(m4a), shown(changed)]).toStrictEqual([both, one]);

      using windows = await edited(
        "lib/taglib/tests/data/wma_rating.wma",
        (f) => f.setProperty("X-RATE", "0.4"),
      );
      const wma = Buffer.from(windows.getFileBuffer());
      wma.write("RATING", wma.indexOf("X-RATE", 0, "utf16le"), "utf16le");
      using old = await edited(new Uint8Array(wma), () => undefined);
      using now = await edited(new Uint8Array(wma), (f) =>
        f.setProperty("RATING", "0.6"),
      );
      expect([
        old.getProperty("RATING"),
        now.getProperty("RATING"),
        sharedUserRating(now.getFileBuffer()),
      ]).toStrictEqual([["0.4"], ["0.6"], 50]);
    });

    it(`[${backend}] in rate can be any number from 0 to 100`, async () => {
      for (const [rate, rating] of [
        ["80", 0.8],
        ["1", 0.01],
        ["0.7", 0.7],
      ] as const) {
        using file = await edited(TEST_FILES.m4a, (f) =>
          f.setMP4Item("rate", rate),
        );
        expect(shown(file)).toStrictEqual({
          rating,
          property: [String(rating)],
          rate,
          old: undefined,
        });
      }
    });

    // Windows Media Player's one star in an MP3 is 1 of 255. A 0 would be no rating.
    it(`[${backend}] that is very low stays one`, async () => {
      const lowest = 1 / 255;
      using m4a = await edited(TEST_FILES.m4a, (f) => f.setRating(lowest));
      using wma = await edited(WMA, (f) =>
        f.setProperty("RATING", String(lowest)),
      );
      using none = await edited(TEST_FILES.m4a, (f) => f.setRating(0));
      expect([
        m4a.getMP4Item("rate"),
        sharedUserRating(wma.getFileBuffer()),
        none.getMP4Item("rate"),
      ]).toStrictEqual(["1", 1, "0"]);
    });

    it(`[${backend}] that is no number from 0 to 100 is reported, and the old one stays`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const path of [TEST_FILES.m4a, WMA]) {
        using file = await tl.open(new Uint8Array(await readFile(path)));
        file.setProperty("RATING", "0.6");
        const refused = ["abc", "4/5", "101", "-1", "70000", "nan"].map(
          (text) => file.setProperties({ RATING: [text] }).notStored,
        );
        expect([refused.flat().length, file.getProperty("RATING")]).toEqual([
          6,
          ["0.6"],
        ]);
        file.setProperty("RATING", "80");
        expect(file.getProperty("RATING")).toStrictEqual(["0.8"]);
      }
    });

    it(`[${backend}] of a WMA file is stored in Windows' own scale`, async () => {
      const seen = [];
      for (const stars of STARS) {
        using file = await edited(WMA, (f) =>
          f.setProperty("RATING", String(stars)),
        );
        seen.push([
          file.getProperty("RATING"),
          sharedUserRating(file.getFileBuffer()),
        ]);
      }
      expect(seen).toStrictEqual([
        [["0"], 0],
        [["0.2"], 1],
        [["0.4"], 25],
        [["0.6"], 50],
        [["0.8"], 75],
        [["1"], 99],
      ]);
    });

    it(`[${backend}] that Windows wrote to a WMA file is shown from 0 to 1`, async () => {
      using file = await edited(
        "lib/taglib/tests/data/wma_rating.wma",
        () => undefined,
      );
      expect([
        sharedUserRating(file.getFileBuffer()),
        file.getProperty("RATING"),
      ]).toStrictEqual([75, ["0.8"]]);
    });

    it(`[${backend}] in a WMA file's POPULARIMETER keeps its rater and counter`, async () => {
      const source = await edited(WMA, (f) =>
        f.setProperty("POPULARIMETER", "a@b.c|51|7"),
      );
      const shownIn = (f: AudioFile) => [
        f.getProperty("RATING"),
        f.getProperty("POPULARIMETER"),
        sharedUserRating(f.getFileBuffer()),
      ];
      using changed = await edited(source.getFileBuffer(), (f) =>
        f.setProperty("RATING", "0.8"),
      );
      using removed = await edited(source.getFileBuffer(), (f) =>
        f.removeProperty("RATING"),
      );
      expect([source, changed, removed].map(shownIn)).toStrictEqual([
        [["0.2"], ["a@b.c|51|7"], undefined],
        [["0.8"], ["a@b.c|204|7"], undefined],
        [undefined, undefined, undefined],
      ]);
      source.dispose();
    });
  }
});
