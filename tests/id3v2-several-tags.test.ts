/**
 * @fileoverview Files that start with several ID3v2 tags (taglib-mfmy.36).
 * TagLib reads the first and overwrites the rest on every save. Here the first
 * tag wins, later ones fill in what it lacks, an edit reaches every tag that
 * holds the field, and everything else in a later tag keeps its bytes (owner
 * decision 2026-12-18). Expectations are read from the saved bytes.
 */

import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearTags } from "../src/simple/index.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const FORMATS = ["mp3", "tta", "flac"] as const;
const enc = new TextEncoder();
const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const syncsafe = (n: number) =>
  Uint8Array.from([21, 14, 7, 0].map((shift) => (n >> shift) & 0x7f));
const readSyncsafe = (b: Uint8Array, at: number) =>
  (b[at] << 21) | (b[at + 1] << 14) | (b[at + 2] << 7) | b[at + 3];

type Frame = [id: string, body: Uint8Array, flags?: number];
const text = (id: string, value: string): Frame => [
  id,
  enc.encode(`\u0003${value}`),
];
const cover = (type: number, mark: string): Frame => [
  "APIC",
  cat(
    enc.encode("\0image/png\0"),
    Uint8Array.of(type, 0),
    enc.encode(`\u0089PNG${mark}`),
  ),
];

function id3v2(frames: Frame[], padding = 0): Uint8Array {
  const body = cat(
    ...frames.map(([id, data, flags = 0]) =>
      cat(enc.encode(id), syncsafe(data.length), Uint8Array.of(0, flags), data),
    ),
    new Uint8Array(padding),
  );
  return cat(
    enc.encode("ID3"),
    Uint8Array.of(4, 0, 0),
    syncsafe(body.length),
    body,
  );
}

/** Each leading ID3v2 tag as "ID=text" lines, NULs as "|". */
function tagsOf(bytes: Uint8Array): string[][] {
  const tags: string[][] = [];
  let at = 0;
  while (Buffer.from(bytes.subarray(at, at + 3)).toString() === "ID3") {
    const end = at + 10 + readSyncsafe(bytes, at + 6);
    const frames: string[] = [];
    let p = at + 10;
    while (p + 10 < end && bytes[p] !== 0) {
      const size = readSyncsafe(bytes, p + 4);
      const id = Buffer.from(bytes.subarray(p, p + 4)).toString();
      const body = Buffer.from(bytes.subarray(p + 11, p + 10 + size));
      frames.push(`${id}=${body.toString("latin1").replaceAll("\0", "|")}`);
      p += 10 + size;
    }
    tags.push(frames);
    at = end;
  }
  return tags;
}

async function audioOf(format: (typeof FORMATS)[number]): Promise<Uint8Array> {
  const bytes = new Uint8Array(await readFile(FIXTURE_PATH[format]));
  if (Buffer.from(bytes.subarray(0, 3)).toString() !== "ID3") return bytes;
  return bytes.subarray(10 + readSyncsafe(bytes, 6));
}

const FIRST: Frame[] = [text("TIT2", "First"), text("TPE1", "Artist")];
const SECOND: Frame[] = [
  text("TIT2", "Second"),
  text("TALB", "Album"),
  text("TCON", "Jazz"),
  text("TXXX", "Custom\0Value"),
  ["PRIV", enc.encode("owner\0\u0001\u0002data")],
  cover(3, "front"),
];

async function edited(
  tl: TagLib,
  source: Uint8Array,
  edit: (file: AudioFile) => void = () => {},
  options?: Parameters<AudioFile["save"]>[0],
): Promise<Uint8Array> {
  const file = await tl.open(source.slice());
  try {
    edit(file);
    expect(file.save(options)).toStrictEqual(true);
    return file.getFileBuffer();
  } finally {
    file.dispose();
  }
}

describe("a file that starts with several ID3v2 tags", () => {
  for (const backend of BACKENDS) {
    const init = () => TagLib.initialize({ forceWasmType: backend });

    it(`[${backend}] reads the first tag, and fills what it lacks from the others`, async () => {
      const tl = await init();
      for (const format of ["mp3", "tta"] as const) {
        const file = await tl.open(
          cat(
            id3v2(FIRST),
            id3v2(SECOND),
            id3v2([text("TALB", "Third"), text("TCOM", "Composer")]),
            await audioOf(format),
          ),
        );
        try {
          const p = file.properties();
          expect({
            format: file.getFormat(),
            title: p.title,
            artist: p.artist,
            album: p.album,
            genre: p.genre,
            composer: p.composer,
            custom: p.CUSTOM,
            scalar: file.tag().album,
            pictures: file.getPictures().map((picture) => picture.type),
            raw: file.getId3v2Frames("TALB").length,
            hertz: (file.audioProperties()?.sampleRate ?? 0) > 0,
          }).toStrictEqual({
            format: format.toUpperCase(),
            title: ["First"],
            artist: ["Artist"],
            album: ["Album"],
            genre: ["Jazz"],
            composer: ["Composer"],
            custom: ["Value"],
            scalar: "Album",
            pictures: ["FrontCover"],
            raw: 1,
            hertz: true,
          });
        } finally {
          file.dispose();
        }
      }
    });

    for (const format of FORMATS) {
      it(`[${backend}] ${format}: saves without an edit keep every tag`, async () => {
        const tl = await init();
        const audio = await audioOf(format);
        const second = id3v2(SECOND, 64);
        let bytes: Uint8Array = cat(id3v2(FIRST), second, audio);
        const sizes: number[] = [];
        for (let save = 0; save < 3; save++) {
          bytes = await edited(tl, bytes);
          sizes.push(bytes.length);
          const buffer = Buffer.from(bytes);
          expect(tagsOf(bytes)).toStrictEqual([
            ["TIT2=First", "TPE1=Artist"],
            tagsOf(second)[0],
          ]);
          expect(buffer.includes(Buffer.from(second)), "later tag bytes").toBe(
            true,
          );
          expect(
            buffer.includes(Buffer.from(audio.subarray(-4096, -200))),
            "audio",
          ).toBe(true);
        }
        expect(sizes[2], "no growth from save to save").toBe(sizes[1]);
      });

      it(`[${backend}] ${format}: an edit reaches every tag holding the field`, async () => {
        const tl = await init();
        const bytes = await edited(
          tl,
          cat(id3v2(FIRST), id3v2(SECOND), await audioOf(format)),
          (file) =>
            file.setProperties({
              title: ["New"],
              artist: ["Other"],
              genre: [],
            }),
        );
        const [first, second] = tagsOf(bytes);
        expect({
          first: [...first].sort(),
          second: [...second].sort(),
        }).toStrictEqual({
          first: ["TIT2=New", "TPE1=Other"],
          // No TPE1: a tag that never held the field does not gain one.
          second: [
            "APIC=image/png|\u0003|\u00c2\u0089PNGfront",
            "PRIV=wner|\u0001\u0002data",
            "TALB=Album",
            "TIT2=New",
            "TXXX=Custom|Value",
          ],
        });
      });
    }

    it(`[${backend}] an edit of a field only the second tag holds updates it there`, async () => {
      const tl = await init();
      const bytes = await edited(
        tl,
        cat(id3v2(FIRST), id3v2(SECOND), await audioOf("mp3")),
        (file) => file.setProperty("album", "New Album"),
        { id3v1: "remove" },
      );
      const [first, second] = tagsOf(bytes);
      expect(first).toContain("TALB=New Album");
      expect(second.filter((line) => line.startsWith("TALB"))).toStrictEqual([
        "TALB=New Album",
      ]);
      const reopened = await tl.open(bytes);
      expect(reopened.getProperty("album")).toStrictEqual(["New Album"]);
      reopened.dispose();
    });

    it(`[${backend}] pictures, ratings and chapters work across the tags`, async () => {
      const tl = await init();
      const source = cat(
        id3v2([...FIRST, cover(4, "back")]),
        id3v2([
          ...SECOND,
          ["POPM", cat(enc.encode("me\0"), Uint8Array.of(128, 0, 0, 0, 7))],
          [
            "CHAP",
            cat(
              enc.encode("c1\0"),
              Uint8Array.of(0, 0, 0, 0, 0, 0, 3, 232),
              new Uint8Array(8).fill(255),
            ),
          ],
        ]),
        await audioOf("mp3"),
      );
      const file = await tl.open(source);
      let saved: Uint8Array;
      try {
        expect({
          pictures: file
            .getPictures()
            .map((picture) => picture.type)
            .sort(),
          counter: file.getRatings()[0]?.counter,
          chapters: file.getChapters().length,
        }).toStrictEqual({
          pictures: ["BackCover", "FrontCover"],
          counter: 7,
          chapters: 1,
        });
        file.setPictures(
          file
            .getPictures()
            .map((picture) =>
              picture.type === "FrontCover"
                ? { ...picture, data: enc.encode("NEWFRONT") }
                : picture,
            ),
        );
        file.setRatings([{ rating: 1, email: "me", counter: 9 }]);
        file.setChapters([]);
        file.save({ id3v1: "remove" });
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const [first, second] = tagsOf(saved);
      const covers = (tag: string[]) =>
        tag
          .filter((line) => line.startsWith("APIC"))
          .map((line) => /(NEWFRONT|front|back)$/.exec(line)?.[1] ?? "")
          .sort();
      expect({
        first: covers(first),
        second: covers(second),
        chapters: [...first, ...second].filter((l) => l.startsWith("CHAP")),
        ratings: second.filter((l) => l.startsWith("POPM")).length,
      }).toStrictEqual({
        first: ["NEWFRONT", "back"],
        second: ["NEWFRONT"],
        chapters: [],
        ratings: 1,
      });
      const reopened = await tl.open(saved);
      expect(reopened.getRatings()[0]?.counter).toBe(9);
      reopened.dispose();
    });

    it(`[${backend}] clearing the tags clears every tag's fields`, async () => {
      const tl = await init();
      const source = cat(id3v2(FIRST), id3v2(SECOND), await audioOf("mp3"));
      // The Simple API runs on its own backend; the same calls are made here.
      const bytes =
        backend === "wasi"
          ? await clearTags(source)
          : await edited(tl, source, (file) => {
              file.setProperties(
                Object.fromEntries(
                  Object.keys(file.properties()).map((key) => [key, []]),
                ),
              );
              file.removePictures();
            });
      expect(tagsOf(bytes).flat()).toStrictEqual([
        "PRIV=wner|\u0001\u0002data",
      ]);
    });

    it(`[${backend}] every save mode keeps the second tag`, async () => {
      const tl = await init();
      const source = cat(id3v2(FIRST), id3v2(SECOND), await audioOf("mp3"));
      for (const options of [
        { id3v1: "keep" },
        { id3v1: "remove" },
        { id3v2Version: 3 },
      ] as const) {
        const bytes = await edited(tl, source, () => {}, options);
        expect(
          Buffer.from(bytes).includes(Buffer.from(id3v2(SECOND))),
          JSON.stringify(options),
        ).toBe(true);
      }
    });

    it(`[${backend}] an unreadable frame in a later tag blocks only an edit of that tag`, async () => {
      const tl = await init();
      const second = id3v2([
        text("TALB", "Album"),
        ["TCOM", enc.encode("\u0003secret"), 0x04],
      ]);
      const source = cat(id3v2(FIRST), second, await audioOf("mp3"));
      const kept = await edited(tl, source, (file) =>
        file.setProperty("artist", "New"),
      );
      expect(Buffer.from(kept).includes(Buffer.from(second))).toBe(true);
      await expect(
        edited(tl, source, (file) => file.setProperty("album", "New")),
      ).rejects.toThrow("TCOM");
    });

    it(`[${backend}] TagLib's own sample shows and keeps its second tag`, async () => {
      const tl = await init();
      const source = new Uint8Array(
        await readFile("lib/taglib/tests/data/duplicate_id3v2.mp3"),
      );
      const file = await tl.open(source);
      const read = [
        file.getPictures().length,
        file.getProperty("trackNumber"),
        file.getProperty("genre"),
      ];
      file.dispose();
      expect(read).toStrictEqual([1, ["7/11"], ["Punk"]]);
      const saved = Buffer.from(await edited(tl, source));
      expect(
        saved.includes(Buffer.from(source.subarray(3943, 3943 + 4106))),
      ).toBe(true);
    });

    it(`[${backend}] a default path load reads a second tag past the header window`, async () => {
      const tl = await init();
      const dir = await mkdtemp(join(tmpdir(), "taglib-tags-"));
      try {
        const path = join(dir, "two.mp3");
        const audio = await audioOf("mp3");
        await writeFile(
          path,
          cat(
            id3v2(FIRST),
            id3v2([cover(3, "x".repeat(1_500_000)), text("TALB", "Late")]),
            ...Array.from({ length: 30 }, () => audio),
          ),
        );
        for (const options of [undefined, { partial: false }]) {
          const file = await tl.open(path, options);
          expect(
            [file.getProperty("album"), file.getPictures().length],
            JSON.stringify(options),
          ).toStrictEqual([["Late"], 1]);
          file.dispose();
        }
      } finally {
        await rm(dir, { recursive: true });
      }
    });
  }
});
