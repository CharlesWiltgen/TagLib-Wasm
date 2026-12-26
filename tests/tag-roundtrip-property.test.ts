/**
 * @fileoverview Property-based roundtrip tests using fast-check.
 *
 * Text of every kind survives a save, in every way of storing it: ID3v2 (Latin-1 or
 * UTF-16), Vorbis comment, MP4, ASF, APEv2, RIFF and Matroska.
 */

import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import * as fc from "fast-check";
import {
  type BackendAdapter,
  type BasicTags,
  forEachBackend,
  readFixture,
} from "./backend-adapter.ts";

// fc.string() alone gives short ASCII. A NUL is refused (thin6-text-boundary.test.ts), and
// an empty text is a removal.
const text = fc
  .oneof(
    fc.string({ unit: "grapheme", minLength: 1, maxLength: 60, size: "max" }),
    fc.string({ unit: "binary", minLength: 1, maxLength: 60, size: "max" }),
    fc.string({ unit: "binary-ascii", minLength: 1, maxLength: 9 }),
    fc.string({
      unit: fc
        .integer({ min: 0xa0, max: 0xff })
        .map((c) => String.fromCharCode(c)),
      minLength: 1,
      maxLength: 60,
      size: "max",
    }),
    fc.string({
      unit: "grapheme",
      minLength: 300,
      maxLength: 2000,
      size: "max",
    }),
  )
  .map((value) => value.replaceAll("\0", "") || "é");

const tagRecord = fc.record(
  {
    title: text,
    artist: text,
    album: text,
    year: fc.integer({ min: 1, max: 9999 }),
    track: fc.integer({ min: 1, max: 999 }),
  },
  { noNullPrototype: true },
);

const FORMATS = [
  "flac",
  "mp3",
  "m4a",
  "ogg",
  "opus",
  "wav",
  "wma",
  "wv",
  "mka",
] as const;

const written = ({ title, artist, album, year, track }: BasicTags) => ({
  title,
  artist,
  album,
  year,
  track,
});

forEachBackend("Tag Roundtrip Properties", (adapter: BackendAdapter) => {
  beforeAll(() => adapter.init());
  afterAll(() => adapter.dispose());

  for (const format of FORMATS) {
    it(`${format}: any text and number reads as it was written, and again after a second save`, async () => {
      const original = await readFixture(format);
      await fc.assert(
        fc.asyncProperty(tagRecord, async (tags) => {
          const once = await adapter.writeTags(original, tags, format);
          const twice = await adapter.writeTags(
            once,
            { comment: "again" },
            format,
          );
          expect([
            written(await adapter.readTags(once, format)),
            written(await adapter.readTags(twice, format)),
          ]).toStrictEqual([tags, tags]);
        }),
        // Few per case, as 36 cases run: 1,350 records of five fields. A save to a path
        // waits for the disk.
        { numRuns: adapter.source === "path" ? 15 : 60 },
      );
    });
  }
});
