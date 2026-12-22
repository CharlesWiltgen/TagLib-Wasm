/**
 * @fileoverview A value that a structured setter cannot store is refused, by its name, and
 * the file can still be used. Nothing is left out without a word (taglib-mfmy.138).
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import type { AudioFile } from "../src/taglib.ts";
import { TagLib } from "../src/taglib.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const TAGLIB = "lib/taglib/tests/data";

/** One file of each format, and whether it can hold a rating. */
const RATED: readonly (readonly [path: string, format: string, boolean])[] = [
  [FIXTURE_PATH.mp3, "MP3", true],
  [FIXTURE_PATH.m4a, "MP4", true],
  [FIXTURE_PATH.flac, "FLAC", true],
  [FIXTURE_PATH.ogg, "OGG", true],
  [FIXTURE_PATH.opus, "OPUS", true],
  [FIXTURE_PATH.wav, "WAV", true],
  [FIXTURE_PATH.tta, "TTA", true],
  [`${TAGLIB}/empty.aiff`, "AIFF", true],
  [`${TAGLIB}/empty10ms.dsf`, "DSF", true],
  [`${TAGLIB}/empty10ms.dff`, "DSDIFF", true],
  [FIXTURE_PATH.wv, "WV", false],
  [FIXTURE_PATH.wma, "ASF", false],
  [FIXTURE_PATH.mka, "MATROSKA", false],
  [`${TAGLIB}/mac-399.ape`, "APE", false],
  [`${TAGLIB}/click.mpc`, "MPC", false],
  [`${TAGLIB}/empty.spx`, "SPEEX", false],
  [`${TAGLIB}/empty_flac.oga`, "OggFLAC", false],
  [`${TAGLIB}/test.mod`, "MOD", false],
];

for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] a structured value that cannot be stored`, () => {
    const open = async (path: string) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      return tl.open(new Uint8Array(await readFile(path)));
    };

    it("is refused for a rating exactly where the format has none", async () => {
      const seen = [];
      for (const [path] of RATED) {
        using file = await open(path);
        let outcome: unknown;
        try {
          file.setRating(1);
          outcome = file.getRating() === 1;
        } catch (error) {
          outcome = (error as { code?: string }).code;
        }
        file.setRatings([]);
        seen.push([path, file.getFormat(), outcome, file.getRating()]);
      }
      expect(seen).toStrictEqual(
        RATED.map(([path, format, holds]) => [
          path,
          format,
          holds ? true : "UNSUPPORTED_OPERATION",
          undefined,
        ]),
      );
    });

    const wrong: Record<string, (file: AudioFile) => void> = {
      "event type 1.5": (file) =>
        file.setEventTimingCodes({ events: [{ timeMs: 0, type: 1.5 }] }),
      "event type -1": (file) =>
        file.setEventTimingCodes({ events: [{ timeMs: 0, type: -1 }] }),
      "event type 256": (file) =>
        file.setEventTimingCodes({ events: [{ timeMs: 0, type: 256 }] }),
      "event type by a wrong name": (file) =>
        file.setEventTimingCodes({
          events: [{ timeMs: 0, type: "verse" as "verseStart" }],
        }),
      "timestampFormat of events": (file) =>
        file.setEventTimingCodes({ timestampFormat: "s" as "ms", events: [] }),
      "lyrics type": (file) =>
        file.setSynchronizedLyrics([
          { language: "eng", type: "text" as "lyrics", lines: [] },
        ]),
      "timestampFormat of lyrics": (file) =>
        file.setSynchronizedLyrics([
          { language: "eng", timestampFormat: "s" as "ms", lines: [] },
        ]),
    };
    for (const [name, edit] of Object.entries(wrong)) {
      it(`is refused as ${name}`, async () => {
        using file = await open(FIXTURE_PATH.mp3);
        expectThrows(() => edit(file), "INVALID_ARGUMENT");
        file.tag().setTitle("Usable");
        file.save();
        expect(file.tag().title).toBe("Usable");
      });
    }

    it("is refused as a style of chapters that does not exist", async () => {
      using file = await open(FIXTURE_PATH.m4a);
      for (const style of [5, "both ", null]) {
        expectThrows(
          () =>
            file.setChapters([{ startTimeMs: 0, title: "A" }], {
              mp4ChapterStyle: style as unknown as "both",
            }),
          "INVALID_ARGUMENT",
          "mp4ChapterStyle",
        );
      }
      expect([file.isValid(), file.getChapters()]).toStrictEqual([true, []]);
    });
  });
}
