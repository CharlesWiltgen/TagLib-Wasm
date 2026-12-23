/**
 * @fileoverview Pending structured channels on a tagless MP3, on both backends.
 *
 * MPEG::File::read() ends with ID3v2Tag(true)
 * (lib/taglib/taglib/mpeg/mpegfile.cpp:510-512), so a file with no ID3v2 tag on
 * disk still has a live, empty tag to write into. hasID3v2Tag() reports only
 * the on-disk location (mpegfile.cpp:462-465); using it to gate the readers
 * suppressed every pending structured write on Emscripten while WASI read it
 * from the live tag.
 */

import { readFile } from "node:fs/promises";
import { expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";

const TAGLESS_MP3 = "tests/test-files/mp3/bitrate-mode/no-xing.mp3";
const BACKENDS = ["wasi", "emscripten"] as const;

for (const backend of BACKENDS) {
  it(`[${backend}] pending structured channels are visible on a tagless MP3`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(new Uint8Array(await readFile(TAGLESS_MP3)));
    try {
      file.setRatings([{ rating: 0.5, email: "user@example.com", counter: 3 }]);
      expect(file.getRatings().map((r) => r.email)).toStrictEqual([
        "user@example.com",
      ]);

      file.setChapters([{ startTimeMs: 0, endTimeMs: 1000, title: "One" }]);
      expect(file.getChapters().map((c) => c.title)).toStrictEqual(["One"]);

      file.setSynchronizedLyrics([
        { language: "eng", lines: [{ timeMs: 0, text: "line" }] },
      ]);
      expect(
        file.getSynchronizedLyrics().map((l) => l.lines[0].text),
      ).toStrictEqual(["line"]);

      file.setEventTimingCodes({ events: [{ timeMs: 0, type: "introStart" }] });
      expect(file.getEventTimingCodes()?.events.length).toStrictEqual(1);

      // A pending clear must reach the live tag as well.
      file.setEventTimingCodes(null);
      expect(file.getEventTimingCodes()).toStrictEqual(null);
    } finally {
      file.dispose();
    }
  });
}
