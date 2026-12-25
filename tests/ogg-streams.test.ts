/**
 * @fileoverview Edits of an Ogg file with a second stream, such as a video beside its sound.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { isTagLibError } from "../src/errors.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { TagLib } from "../src/taglib.ts";
import { oggPackets, oggPageHeads, oggPages } from "./ogg-pages.ts";

const EDITED = 7;
const OTHER = 8;
const LONG = "T".repeat(150_000);

const packetsOf = (path: string) =>
  oggPackets(new Uint8Array(readFileSync(`tests/test-files/${path}`)));
const SOURCES = {
  FLAC: packetsOf("oga/flac-picture-blocks.oga"),
  Vorbis: packetsOf("ogg/kiss-snippet.ogg"),
  Opus: packetsOf("opus/kiss-snippet.opus"),
  Speex: packetsOf("speex/kiss-snippet.spx"),
};
const OTHER_PAGES = oggPages(
  [80, 90, 100, 110].map((size) => Buffer.alloc(size, size)),
  OTHER,
);

/** `data` in a picture block of a FLAC. */
function pictureBlock(data: Uint8Array): Buffer {
  const head = Buffer.alloc(45);
  head[0] = 6;
  head.writeUIntBE(41 + data.length, 1, 3);
  head.writeUInt32BE(3, 4);
  head.writeUInt32BE(9, 8);
  head.write("image/png", 12);
  head.writeUInt32BE(data.length, 41);
  return Buffer.concat([head, data]);
}

for (const backend of ["wasi", "emscripten"] as const) {
  const saved = async (pages: Buffer[], edit: (file: AudioFile) => void) => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    using file = await tl.open(new Uint8Array(Buffer.concat(pages)));
    edit(file);
    file.save();
    return Buffer.from(file.getFileBuffer());
  };

  describe(`[${backend}] an Ogg file with a second stream`, () => {
    it.each(
      Object.entries(SOURCES).flatMap(([format, packets]) => [
        { format, title: LONG, packets },
        { format, title: "New", packets },
      ]),
    )("$format keeps the number of each page", async ({ packets, title }) => {
      const own = oggPages(packets, EDITED);
      // The second stream ends in front of the audio.
      const result = await saved(
        [
          own[0],
          OTHER_PAGES[0],
          own[1],
          ...OTHER_PAGES.slice(1),
          ...own.slice(2),
        ],
        (file) => file.setProperty("title", title),
      );
      const heads = oggPageHeads(result);
      const edited = heads.filter((head) => head.stream === EDITED);
      expect({
        others: OTHER_PAGES.every((page) => result.includes(page)),
        numbers: edited.map((head) => head.number),
        areIntact: heads.every((head) => head.isIntact),
      }).toStrictEqual({
        others: true,
        numbers: edited.map((_, i) => i),
        areIntact: true,
      });
    });

    it("keeps the stream where a Vorbis file has it first", async () => {
      const own = oggPages(SOURCES.Vorbis, EDITED);
      const result = await saved(
        [
          OTHER_PAGES[0],
          own[0],
          OTHER_PAGES[1],
          ...own.slice(1),
          ...OTHER_PAGES.slice(2),
        ],
        (file) => file.setProperty("title", LONG),
      );
      const numbers = oggPageHeads(result)
        .filter((head) => head.stream === EDITED)
        .map((head) => head.number);
      expect([
        OTHER_PAGES.every((page) => result.includes(page)),
        numbers,
      ]).toStrictEqual([true, numbers.map((_, i) => i)]);
    });

    // TagLib writes a packet over all pages from its first to its last.
    it("is not saved where that would delete a part of the other stream", async () => {
      const [first, comment, , , ...audio] = SOURCES.FLAC;
      const image = pictureBlock(Buffer.alloc(100_000, 9));
      const own = oggPages([first, comment, image, ...audio], EDITED);
      const inside = [
        own[0],
        OTHER_PAGES[0],
        ...own.slice(1, 3),
        OTHER_PAGES[1],
        ...own.slice(3),
        ...OTHER_PAGES.slice(2),
      ];
      const slug = await saved(inside, (file) => file.removePictures()).catch(
        (error: unknown) =>
          isTagLibError(error, "SAVE_REFUSED") && error.message.split(":")[0],
      );
      const renamed = await saved(inside, (file) =>
        file.setProperty("title", "New"),
      );
      expect([
        slug,
        OTHER_PAGES.every((page) => renamed.includes(page)),
      ]).toStrictEqual(["interleaved-streams", true]);
    });
  });
}
