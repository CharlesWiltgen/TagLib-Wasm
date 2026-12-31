/**
 * @fileoverview Edits of an Ogg file with a second stream, such as a video beside its sound.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { isTagLibError } from "../src/errors.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { TagLib } from "../src/taglib.ts";
import {
  markAsFirst,
  oggPackets,
  oggPageHeads,
  oggPages,
} from "./ogg-pages.ts";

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

  // TagLib 2.3.3 reads the length from the last page, and none if that is cut off.
  it(`[${backend}] an Ogg file that is cut off has the length of what is there`, async () => {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    for (const path of [
      "ogg/kiss-snippet.ogg",
      "opus/kiss-snippet.opus",
      "speex/kiss-snippet.spx",
    ]) {
      const whole = readFileSync(`tests/test-files/${path}`);
      const last = whole.lastIndexOf("OggS");
      const lengthOf = async (bytes: Buffer) => {
        using file = await tl.open(new Uint8Array(bytes));
        return file.audioProperties()!.durationMs;
      };
      const wanted = await lengthOf(whole.subarray(0, last));
      expect(wanted, path).toBeGreaterThan(0);
      expect(
        [
          await lengthOf(whole.subarray(0, -1)),
          await lengthOf(whole.subarray(0, last + 10)),
        ],
        path,
      ).toStrictEqual([wanted, wanted]);
    }
  });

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

    // Both packets are written, and each time TagLib renumbers what is behind. With one of
    // these sizes, the file has as many pages as before.
    it("keeps the numbers when the text grows as a picture goes", async () => {
      const [first, comment, , , ...audio] = SOURCES.FLAC;
      const image = pictureBlock(Buffer.alloc(600_000, 9));
      const own = oggPages([first, comment, image, ...audio], EDITED);
      const source = [
        own[0],
        OTHER_PAGES[0],
        own[1],
        ...OTHER_PAGES.slice(1),
        ...own.slice(2),
      ];
      const wrong: number[] = [];
      for (const size of [70_000, 80_000, 90_000]) {
        const result = await saved(source, (file) => {
          file.removePictures();
          file.setProperty("title", "T".repeat(size));
        });
        const numbers = oggPageHeads(result)
          .filter((head) => head.stream === EDITED)
          .map((head) => head.number);
        const isRight =
          OTHER_PAGES.every((page) => result.includes(page)) &&
          numbers.every((number, i) => number === i);
        if (!isRight) wrong.push(size);
      }
      expect(wrong).toStrictEqual([]);
    });

    it("leaves a file that is joined to it as it is", async () => {
      const own = oggPages(SOURCES.Opus, EDITED);
      const part = [
        own[0],
        OTHER_PAGES[0],
        ...own.slice(1),
        ...OTHER_PAGES.slice(1),
      ];
      const result = await saved([...part, ...part], (file) =>
        file.setProperty("title", LONG),
      );
      const second = Buffer.concat(part);
      expect(result.subarray(-second.length).equals(second)).toBe(true);
    });

    // Without an end page, TagLib goes on to renumber into what is behind.
    it.each([
      ["another number", OTHER],
      ["the same number", EDITED],
    ])("leaves a joined file with %s behind a cut one", async (_, number) => {
      const cut = oggPages(SOURCES.Opus, EDITED).slice(0, -1);
      const second = oggPages(SOURCES.Opus, number);
      const result = await saved([...cut, ...second], (file) =>
        file.setProperty("title", LONG),
      );
      const front = oggPageHeads(result).slice(0, -second.length);
      expect({
        second: result.includes(Buffer.concat(second)),
        numbers: front.map((head) => head.number),
        areIntact: front.every((head) => head.isIntact),
      }).toStrictEqual({
        second: true,
        numbers: front.map((_page, i) => i),
        areIntact: true,
      });
    });

    it.each([
      ["another number", OTHER, "New"],
      ["the same number", EDITED, LONG],
    ])(
      "leaves a cut file with %s behind one with two pages marked as first",
      async (_, number, title) => {
        const own = oggPages(SOURCES.Opus, EDITED).slice(0, 4);
        markAsFirst(own[1]);
        const second = Buffer.concat(oggPages(SOURCES.Opus, number)).subarray(
          0,
          -10,
        );
        const result = await saved([...own, second], (file) =>
          file.setProperty("title", title),
        );
        const front = oggPageHeads(
          result.subarray(0, result.length - second.length),
        );
        expect({
          second: result.subarray(-second.length).equals(second),
          numbers: front.map((head) => head.number),
          areIntact: front.every((head) => head.isIntact),
        }).toStrictEqual({
          second: true,
          numbers: front.map((_page, i) => i),
          areIntact: true,
        });
      },
    );

    it("counts on past a page that is marked as a first one", async () => {
      const own = oggPages(SOURCES.Opus, EDITED);
      markAsFirst(own[3]);
      const result = await saved([...own, ...OTHER_PAGES], (file) =>
        file.setProperty("title", LONG),
      );
      const numbers = oggPageHeads(result)
        .filter((head) => head.stream === EDITED)
        .map((head) => head.number);
      expect(numbers).toStrictEqual(numbers.map((_, i) => i));
    });

    // TagLib took the first page of the joined file for the rest of the text.
    it("is not saved where the text is cut off in front of a joined file", async () => {
      const [first, comment, ...audio] = SOURCES.Opus;
      const cut = oggPages(
        [first, Buffer.concat([comment, Buffer.alloc(100_000)]), ...audio],
        EDITED,
      ).slice(0, 2);
      const slug = await saved(
        [...cut, ...oggPages(SOURCES.Opus, EDITED)],
        (file) => file.setProperty("title", "New"),
      ).catch(
        (error: unknown) =>
          isTagLibError(error, "SAVE_REFUSED") && error.message.split(":")[0],
      );
      expect(slug).toBe("interleaved-streams");
    });

    // The page then takes in what stands behind it, and TagLib writes over all of it.
    it.each([
      [
        "a second stream",
        [...OTHER_PAGES, ...oggPages(SOURCES.Opus, EDITED).slice(2)],
      ],
      ["a joined file", oggPages(SOURCES.Opus, OTHER)],
      ["a joined file with the same number", oggPages(SOURCES.Opus, EDITED)],
    ])(
      "%s is safe behind a page of the text that lacks bytes",
      async (_, behind) => {
        const [first, comment, ...audio] = SOURCES.Opus;
        const own = oggPages(
          [first, Buffer.concat([comment, Buffer.alloc(30_000)]), ...audio],
          EDITED,
        );
        for (const missing of [1, 500]) {
          const slug = await saved(
            [own[0], own[1].subarray(0, -missing), ...behind],
            (file) => file.setProperty("title", "New"),
          ).catch(
            (error: unknown) =>
              isTagLibError(error, "SAVE_REFUSED") &&
              error.message.split(":")[0],
          );
          expect(slug, `${missing} bytes`).toBe("interleaved-streams");
        }
      },
    );

    it("is not saved where the text is missing in front of a joined file", async () => {
      const own = oggPages(SOURCES.FLAC, EDITED);
      const slugs = [];
      for (const pages of [1, 2, 3]) {
        slugs.push(
          await saved([...own.slice(0, pages), ...own], (file) =>
            file.setProperty("title", "New"),
          ).catch(
            (error: unknown) =>
              isTagLibError(error, "SAVE_REFUSED") &&
              error.message.split(":")[0],
          ),
        );
      }
      expect(slugs).toStrictEqual(Array(3).fill("interleaved-streams"));
    });

    it("is saved where the text has the name of a page in it", async () => {
      const titles = [];
      for (const packets of Object.values(SOURCES)) {
        const first = await saved(oggPages(packets, EDITED), (file) =>
          file.setProperty("comment", "OggS ".repeat(3)),
        );
        const second = await saved([first], (file) =>
          file.setProperty("title", "New"),
        );
        const tl = await TagLib.initialize({ forceWasmType: backend });
        using file = await tl.open(new Uint8Array(second));
        titles.push([file.tag().title, file.tag().comment]);
      }
      expect(titles).toStrictEqual(Array(4).fill(["New", "OggS ".repeat(3)]));
    });

    it("is protected behind an ID3v2 tag too", async () => {
      const tag = Buffer.from(
        "ID3\x04\0\0\0\0\0\x0a".padEnd(20, "\0"),
        "latin1",
      );
      const own = oggPages(SOURCES.Opus, EDITED);
      const result = await saved(
        [
          tag,
          own[0],
          OTHER_PAGES[0],
          own[1],
          ...OTHER_PAGES.slice(1),
          ...own.slice(2),
        ],
        (file) => file.setProperty("title", LONG),
      );
      expect(OTHER_PAGES.every((page) => result.includes(page))).toBe(true);
    });

    // Until 2.3.3, TagLib wrote a packet over all pages from its first to its last.
    it.each([
      ["a shorter text", (file: AudioFile) => file.setProperty("title", "New")],
      ["no picture", (file: AudioFile) => file.removePictures()],
    ])("stays whole inside what is written anew: %s", async (_, edit) => {
      const [first, comment, , , ...audio] = SOURCES.FLAC;
      const own = oggPages(
        [
          first,
          Buffer.concat([comment, Buffer.alloc(100_000)]),
          pictureBlock(Buffer.alloc(100_000, 9)),
          ...audio,
        ],
        EDITED,
      );
      const result = await saved(
        [
          own[0],
          OTHER_PAGES[0],
          own[1],
          OTHER_PAGES[1],
          ...own.slice(2, 4),
          OTHER_PAGES[2],
          ...own.slice(4),
          OTHER_PAGES[3],
        ],
        edit,
      );
      const heads = oggPageHeads(result);
      const numbersOf = (stream: number) =>
        heads
          .filter((head) => head.stream === stream)
          .map((head) => head.number);
      expect({
        others: OTHER_PAGES.every((page) => result.includes(page)),
        otherNumbers: numbersOf(OTHER),
        numbers: numbersOf(EDITED),
        areIntact: heads.every((head) => head.isIntact),
        audio: audio.every((packet) => result.includes(packet)),
      }).toStrictEqual({
        others: true,
        otherNumbers: [0, 1, 2, 3],
        numbers: numbersOf(EDITED).map((_number, i) => i),
        areIntact: true,
        audio: true,
      });
    });
  });
}
