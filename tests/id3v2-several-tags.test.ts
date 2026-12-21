/**
 * @fileoverview Files that start with several ID3v2 tags (taglib-mfmy.36).
 * TagLib reads the first and overwrites the rest on every save. Here all are
 * kept: the first that holds a field is the one shown for it, an edit reaches every tag that
 * holds the field, and everything else in a later tag keeps its bytes (owner
 * decision 2026-12-18). Expectations are read from the saved bytes.
 */

import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { Chapter } from "../src/index.ts";
import { clearTags } from "../src/simple/index.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FileOperationError } from "../src/errors.ts";
import { replaceAudioFilePictureByType } from "../src/taglib/audio-file-surface.ts";
import { expectThrows } from "./_assert-helpers.ts";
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
const latin1 = (id: string, value: string): Frame => [
  id,
  enc.encode(`\0${value}`),
];
const cover = (type: number, mark: string): Frame => [
  "APIC",
  cat(
    enc.encode("\0image/png\0"),
    Uint8Array.of(type, 0),
    enc.encode(`\u0089PNG${mark}`),
  ),
];

/** Bodies of an ID3v2.2 or 2.3 tag stay under 128 bytes: plain sizes. */
function id3v2(
  frames: Frame[],
  padding = 0,
  version: 2 | 3 | 4 = 4,
): Uint8Array {
  const body = cat(
    ...frames.map(([id, data, flags = 0]) =>
      version === 2
        ? cat(enc.encode(id), syncsafe(data.length).subarray(1), data)
        : cat(
            enc.encode(id),
            syncsafe(data.length),
            Uint8Array.of(0, flags),
            data,
          ),
    ),
    new Uint8Array(padding),
  );
  return cat(
    enc.encode("ID3"),
    Uint8Array.of(version, 0, 0),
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
      const wide = id.startsWith("T") && bytes[p + 10] === 1;
      const value = wide
        ? body.toString("utf16le").replaceAll("\uFEFF", "")
        : body.toString("latin1");
      frames.push(`${id}=${value.replaceAll("\0", "|")}`);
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

    it(`[${backend}] an edit of a later tag keeps its other frames' bytes`, async () => {
      const tl = await init();
      const second: Record<3 | 4, Frame[]> = {
        4: [
          ["TCOM", enc.encode("\u0003secret"), 0x04], // encrypted
          ["XABC", enc.encode("unknown frame")],
          text("TALB", "Album"),
          ["PRIV", enc.encode("owner\0data")],
        ],
        // Frames ID3v2.4 has no equivalent of; TagLib drops them.
        3: [
          ["RVAD", Uint8Array.of(3, 16, 1, 2, 3, 4)],
          latin1("TSIZ", "12345"),
          latin1("TALB", "Album"),
          latin1("TYER", "1986"),
          latin1("TDAT", "2503"),
        ],
      };
      for (const version of [3, 4] as const) {
        const bytes = Buffer.from(
          await edited(
            tl,
            cat(
              id3v2(FIRST),
              id3v2(second[version], 40, version),
              await audioOf("mp3"),
            ),
            (file) => file.setProperty("album", "New"),
            { id3v1: "remove" },
          ),
        );
        for (const frame of second[version]) {
          const raw = Buffer.from(id3v2([frame], 0, version).subarray(10));
          expect(bytes.includes(raw), `v2.${version} ${frame[0]}`).toBe(
            frame[0] !== "TALB",
          );
        }
        const reopened = await tl.open(new Uint8Array(bytes));
        expect(reopened.getProperty("album")).toStrictEqual(["New"]);
        reopened.dispose();
      }
    });

    it(`[${backend}] a later ID3v2.2 tag opens, reads and survives`, async () => {
      const tl = await init();
      const known: Frame[] = [
        latin1("TAL", "Album"),
        latin1("TYE", "1986"),
        latin1("TDA", "2503"),
        latin1("TIM", "1020"),
        latin1("TSI", "12345"),
        ["RVA", Uint8Array.of(3, 16, 1, 2, 3, 4)],
      ];
      // ID3v2.4 has no name for the last one.
      const second = id3v2([...known, ["XYZ", enc.encode("unknown")]], 0, 2);
      for (const format of FORMATS) {
        const source = cat(id3v2(FIRST), second, await audioOf(format));
        const file = await tl.open(source.slice());
        if (format !== "flac") {
          expect(file.getProperty("album"), format).toStrictEqual(["Album"]);
        }
        file.dispose();
        const saved = Buffer.from(await edited(tl, source));
        expect(saved.includes(Buffer.from(second)), format).toBe(true);
      }
      const setAlbum = (file: AudioFile) => file.setProperty("album", "New");
      const audio = await audioOf("mp3");
      const bytes = await edited(
        tl,
        cat(id3v2(FIRST), id3v2(known, 0, 2), audio),
        setAlbum,
      );
      expect(tagsOf(bytes)[1]).toContain("TALB=New");
      for (const kept of ["RVAD", "TSIZ", "1986-03-25T10:20"]) {
        expect(Buffer.from(bytes).includes(kept), kept).toBe(true);
      }
      const refused = await tl.open(cat(id3v2(FIRST), second, audio));
      setAlbum(refused);
      expectThrows(
        () => refused.save(),
        FileOperationError,
        "second ID3v2 tag",
      );
      refused.dispose();
    });

    it(`[${backend}] a later ID3v2.3 date reads as one date and does not spread`, async () => {
      const tl = await init();
      const second = id3v2(
        [
          latin1("TYER", "1986"),
          latin1("TDAT", "2503"),
          latin1("TIME", "1020"),
        ],
        0,
        3,
      );
      const audio = await audioOf("mp3");
      const undated = await tl.open(cat(id3v2(FIRST), second, audio));
      expect([
        undated.getProperty("date")?.[0].slice(0, 10),
        undated.getProperty("date")?.length,
        undated.tag().year,
      ]).toStrictEqual(["1986-03-25", 1, 1986]);
      undated.dispose();
      let bytes: Uint8Array = cat(
        id3v2([...FIRST, text("TDRC", "1999")]),
        second,
        audio,
      );
      for (let save = 0; save < 3; save++) {
        bytes = await edited(tl, bytes, () => {}, { id3v1: "remove" });
        expect(tagsOf(bytes)[0]).toStrictEqual([
          "TIT2=First",
          "TPE1=Artist",
          "TDRC=1999",
        ]);
        expect(Buffer.from(bytes).includes(Buffer.from(second))).toBe(true);
      }
      const changed = await edited(
        tl,
        bytes,
        (file) => file.setProperty("date", "2001-02-03"),
        { id3v1: "remove" },
      );
      expect(tagsOf(changed)).toStrictEqual([
        ["TIT2=First", "TPE1=Artist", "TDRC=2001-02-03"],
        ["TYER=2001", "TDAT=0302"],
      ]);
    });

    it(`[${backend}] an edit of one credit or number leaves the others in a later tag`, async () => {
      const tl = await init();
      const source = cat(
        id3v2([text("TIPL", "producer\0P"), text("TRCK", "3")]),
        id3v2([
          text("TIPL", "producer\0P\0mix\0M\0arranger\0AR"),
          text("TMCL", "guitar\0G\0bass\0B"),
          text("TRCK", "3/12"),
        ]),
        await audioOf("mp3"),
      );
      const file = await tl.open(source.slice());
      expect([
        file.getProperty("PRODUCER"),
        file.getProperty("MIXER"),
        file.getProperty("PERFORMER:BASS"),
      ]).toStrictEqual([["P"], ["M"], ["B"]]);
      file.dispose();
      const untouched = await edited(tl, source, () => {}, { id3v1: "remove" });
      expect(tagsOf(untouched)[0]).toStrictEqual(["TIPL=producer|P", "TRCK=3"]);
      const bytes = await edited(
        tl,
        source,
        (f) =>
          f.setProperties({
            PRODUCER: ["P2"],
            "PERFORMER:GUITAR": ["G2"],
            trackNumber: ["4"],
          }),
        { id3v1: "remove" },
      );
      expect(new Set(tagsOf(bytes)[1])).toStrictEqual(
        new Set([
          "TIPL=producer|P2|mix|M|arranger|AR",
          "TMCL=guitar|G2|bass|B",
          "TRCK=4/12",
        ]),
      );
    });

    it(`[${backend}] synchronized lyrics of one language leave another's alone`, async () => {
      const tl = await init();
      const sylt = (language: string, line: string): Frame => [
        "SYLT",
        cat(
          enc.encode(`\u0003${language}\u0002\u0001\0${line}\0`),
          Uint8Array.of(0, 0, 0, 10),
        ),
      ];
      const source = cat(
        id3v2([...FIRST, sylt("eng", "line")]),
        id3v2([sylt("fra", "ligne")]),
        await audioOf("mp3"),
      );
      const bytes = await edited(tl, source, (file) => {
        const lyrics = file.getSynchronizedLyrics();
        expect(lyrics.map((l) => l.language)).toStrictEqual(["eng", "fra"]);
        lyrics[0].lines = [{ timeMs: 5, text: "new" }];
        file.setSynchronizedLyrics(lyrics);
      });
      const [first, second] = tagsOf(bytes);
      expect([
        first.some((line) => line.includes("new")),
        second.length,
        second[0].includes("ligne"),
      ]).toStrictEqual([true, 1, true]);
    });

    it(`[${backend}] a damaged frame in a later tag does not spread`, async () => {
      const tl = await init();
      const second = id3v2([
        ["SYLT", Uint8Array.of(3)],
        ["COMM", enc.encode("\u0003en")],
        text("TALB", "Album"),
      ]);
      let bytes: Uint8Array = cat(id3v2(FIRST), second, await audioOf("mp3"));
      for (let save = 0; save < 3; save++) {
        bytes = await edited(tl, bytes, () => {}, { id3v1: "remove" });
        expect(tagsOf(bytes)[0]).toStrictEqual(["TIT2=First", "TPE1=Artist"]);
        expect(Buffer.from(bytes).includes(Buffer.from(second))).toBe(true);
      }
    });

    it(`[${backend}] a flagged frame in a later tag is shown and replaced`, async () => {
      const tl = await init();
      // "Discard this frame if the tag is altered": 0x40 in ID3v2.4.
      const flagged = id3v2([text("TALB", "Old"), text("TCOM", "Composer")]);
      flagged[10 + 8] = 0x40;
      const source = cat(id3v2(FIRST), flagged, await audioOf("mp3"));
      const file = await tl.open(source.slice());
      expect(file.getProperty("album")).toStrictEqual(["Old"]);
      file.dispose();
      const bytes = await edited(tl, source, (f) =>
        f.setProperty("album", "New"),
      );
      expect(new Set(tagsOf(bytes)[1])).toStrictEqual(
        new Set(["TALB=New", "TCOM=Composer"]),
      );
    });

    it(`[${backend}] unusual forms of a later tag are edited in place`, async () => {
      const tl = await init();
      const frames = [
        text("TALB", "Album"),
        ["TCOM", enc.encode("\u0003secret"), 0x04] as Frame,
        ["PRIV", enc.encode("o\0\u0001")] as Frame, // a short last frame
      ];
      const withFlags = (flags: number, footer = false) => {
        const tag = id3v2(frames);
        tag[5] = flags;
        if (!footer) return tag;
        const end = tag.slice(0, 10);
        end.set(enc.encode("3DI"), 0);
        return cat(tag, end);
      };
      const forms = {
        footer: withFlags(0x10, true),
        experimental: withFlags(0x20),
        unsynchronised: withFlags(0x80),
      };
      for (const [name, second] of Object.entries(forms)) {
        const bytes = Buffer.from(
          await edited(
            tl,
            cat(id3v2(FIRST), second, await audioOf("mp3")),
            (file) => file.setProperty("album", "New"),
            { id3v1: "remove" },
          ),
        );
        const tags = tagsOf(new Uint8Array(bytes));
        expect(tags[1], name).toContain("TALB=New");
        expect(tags[1], name).toContain("TCOM=secret");
        expect(tags[1], name).toContain("PRIV=|\u0001");
        expect(bytes.includes(Buffer.from("Album")), name).toBe(false);
      }
    });

    it(`[${backend}] an edit of a later tag with unread bytes is refused, and only that`, async () => {
      const tl = await init();
      const junk = id3v2([text("TALB", "Album")], 40);
      junk.set(enc.encode("not padding"), junk.length - 20);
      // A last frame that states more bytes than the tag has.
      const cutOff = id3v2([text("TALB", "Album"), text("TCOM", "Composer")]);
      cutOff[Buffer.from(cutOff).indexOf("TCOM") + 7] += 5;
      for (const [name, second] of Object.entries({ junk, cutOff })) {
        const source = cat(id3v2(FIRST), second, await audioOf("mp3"));
        const kept = await edited(tl, source, (file) =>
          file.setProperty("artist", "New"),
        );
        expect(Buffer.from(kept).includes(Buffer.from(second)), name).toBe(
          true,
        );
        const file = await tl.open(source.slice());
        file.setProperty("album", "New");
        expect(() => file.save(), name).toThrow("second ID3v2 tag");
        expect(Buffer.compare(file.getFileBuffer(), source), name).toBe(0);
        file.dispose();
      }
    });

    it(`[${backend}] an edit reaches a later tag's other spelling of the field`, async () => {
      const tl = await init();
      const bytes = await edited(
        tl,
        cat(
          id3v2([...FIRST, text("TPE2", "Old")]),
          id3v2([text("TXXX", "ALBUM ARTIST\0Old"), text("TALB", "Album")]),
          await audioOf("mp3"),
        ),
        (file) => file.setProperty("albumArtist", "New"),
        { id3v1: "remove" },
      );
      expect(new Set(tagsOf(bytes)[1])).toStrictEqual(
        new Set(["TPE2=New", "TALB=Album"]),
      );
    });

    it(`[${backend}] an ID3v1 tag does not edit the later tags`, async () => {
      const tl = await init();
      const full = "A title that is longer than thirty characters";
      const id3v1 = new Uint8Array(128);
      id3v1.set(enc.encode(`TAG${full.slice(0, 30)}`), 0);
      id3v1[127] = 255;
      const damaged = id3v2(
        [text("TIT2", ""), text("TCOM", "Composer"), cover(3, "front")],
        40,
      );
      damaged.set(enc.encode("not padding"), damaged.length - 20);
      const later = {
        "a damaged tag with an empty title": [FIRST.slice(1), damaged],
        "a full title behind an empty one": [
          [text("TIT2", ""), ...FIRST.slice(1)],
          id3v2([text("TIT2", full), text("TCOM", "Composer")]),
        ],
      } as const;
      for (const [name, [first, second]] of Object.entries(later)) {
        for (const mode of ["write", "keep"] as const) {
          const bytes = await edited(
            tl,
            cat(id3v2([...first]), second, await audioOf("mp3"), id3v1),
            () => {},
            { id3v1: mode },
          );
          expect(
            Buffer.from(bytes).includes(Buffer.from(second)),
            `${name}, ${mode}`,
          ).toBe(true);
        }
      }
      const file = await tl.open(
        cat(
          id3v2([...later["a full title behind an empty one"][0]]),
          later["a full title behind an empty one"][1],
          await audioOf("mp3"),
          id3v1,
        ),
      );
      expect(file.getProperty("title")).toStrictEqual([full]);
      file.dispose();
    });

    it(`[${backend}] later tags in the forms iTunes writes are edited`, async () => {
      const tl = await init();
      // ID3v2.2 names in an ID3v2.3 tag.
      const oldNames = id3v2(
        [latin1("TP1\0", "Artist"), latin1("TCP ", "1"), latin1("TALB", "A")],
        0,
        3,
      );
      // Plain sizes in an ID3v2.4 tag, in the middle and at the end.
      const plain = (frames: Frame[]) => {
        const tag = id3v2(frames);
        let at = 10;
        for (const [, body] of frames) {
          new DataView(tag.buffer).setUint32(at + 4, body.length);
          at += 10 + body.length;
        }
        return tag;
      };
      const big = cover(3, "x".repeat(300));
      const forms = {
        oldNames,
        middle: plain([big, text("TALB", "A")]),
        last: plain([text("TALB", "A"), big]),
      };
      for (const [name, second] of Object.entries(forms)) {
        const source = cat(id3v2(FIRST), second, await audioOf("mp3"));
        const bytes = await edited(tl, source, (file) =>
          file.setProperty("album", "New"),
        );
        const reopened = await tl.open(bytes);
        expect(
          [
            reopened.getProperty("album"),
            reopened.getPictures()[0]?.data.length,
          ],
          name,
        ).toStrictEqual([
          ["New"],
          name === "oldNames"
            ? undefined
            : enc.encode(`\u0089PNG${"x".repeat(300)}`).length,
        ]);
        reopened.dispose();
      }
    });

    it(`[${backend}] an empty field hides no later tag's value`, async () => {
      const tl = await init();
      const file = await tl.open(
        cat(
          id3v2([text("TPE1", "Artist")]),
          id3v2([text("TIT2", "")]),
          id3v2([text("TIT2", "Third")]),
          await audioOf("mp3"),
        ),
      );
      expect(file.getProperty("title")).toStrictEqual(["Third"]);
      file.dispose();
    });

    it(`[${backend}] a flagged field in the first tag still wins`, async () => {
      const tl = await init();
      const first = id3v2([text("TALB", "First"), text("TIT2", "T")]);
      first[10 + 8] = 0x40;
      const file = await tl.open(
        cat(first, id3v2([text("TALB", "Second")]), await audioOf("mp3")),
      );
      expect(file.getProperty("album")).toStrictEqual(["First"]);
      file.dispose();
    });

    it(`[${backend}] clearing one field never drops a damaged later tag`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      // A bad ID stops TagLib before the cover.
      const hidden = id3v2([
        text("TALB", "Album"),
        ["bad!", enc.encode("x")],
        cover(3, "front"),
      ]);
      // A size that reaches into the audio.
      const overrun = id3v2([text("TALB", "Album")]);
      overrun.set(syncsafe(readSyncsafe(overrun, 6) + 5000), 6);
      for (const [name, second] of Object.entries({ hidden, overrun })) {
        const source = cat(id3v2(FIRST), second, audio);
        const file = await tl.open(source.slice());
        file.setProperties({ album: [] });
        expect(() => file.save(), name).toThrow("second ID3v2 tag");
        expect(Buffer.compare(file.getFileBuffer(), source), name).toBe(0);
        file.dispose();
      }
      // Nor does a clear that leaves nothing TagLib can read.
      for (const first of [FIRST, []]) {
        const all = await tl.open(cat(id3v2(first, 20), hidden, audio));
        all.setProperties({ title: [], artist: [], album: [] });
        expect(() => all.save()).toThrow("second ID3v2 tag");
        all.dispose();
      }
    });

    it(`[${backend}] an empty comment in the first tag gives way to a later one`, async () => {
      const tl = await init();
      const comment = (value: string): Frame => [
        "COMM",
        enc.encode(`\u0003eng\0${value}`),
      ];
      const file = await tl.open(
        cat(
          id3v2([...FIRST, comment("")]),
          id3v2([comment("Real")]),
          await audioOf("mp3"),
        ),
      );
      expect([file.getProperty("comment"), file.tag().comment]).toStrictEqual([
        ["Real"],
        "Real",
      ]);
      file.dispose();
    });

    it(`[${backend}] stripping a FLAC file's ID3 tags drops every ID3v2 tag`, async () => {
      const tl = await init();
      const second = id3v2([
        text("TALB", "Album"),
        ["TCOM", enc.encode("\u0003secret"), 0x04],
      ]);
      const source = cat(id3v2(FIRST), second, await audioOf("flac"));
      const bytes = await edited(tl, source, (file) => {
        file.stripId3Tags();
        file.setId3v2Frames("TIT2", [enc.encode("\u0003Fresh")]);
      });
      expect(tagsOf(bytes)).toStrictEqual([["TIT2=Fresh"]]);
      expect(
        tagsOf(await edited(tl, source, (f) => f.stripId3Tags())),
      ).toStrictEqual([]);
    });

    it(`[${backend}] a chapter edit keeps what only the second tag's chapter holds`, async () => {
      const tl = await init();
      const chapter = (
        id: string,
        start: number,
        ...frames: Frame[]
      ): Frame => [
        "CHAP",
        cat(
          enc.encode(`${id}\0`),
          ...[start, start + 1000, 0xffffffff, 0xffffffff].map((n) =>
            Uint8Array.from(
              [24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff),
            ),
          ),
          id3v2(frames).subarray(10),
        ),
      ];
      const source = cat(
        id3v2([
          text("TIT2", "T"),
          chapter("c1", 0, text("TIT2", "One"), cover(3, "first")),
          chapter("c2", 1000, text("TIT2", "Two")),
        ]),
        id3v2([
          chapter("c1", 0, text("TIT2", "Old"), text("TIT3", "only here")),
          chapter("c2", 1000, text("TIT2", "Two"), cover(3, "second")),
        ]),
        await audioOf("mp3"),
      );
      /** Each tag's chapters as "ID title" and the marks they hold. */
      const chapters = async (edit: (file: AudioFile) => void) =>
        tagsOf(await edited(tl, source, edit)).map((frames) =>
          frames
            .filter((f) => f.startsWith("CHAP"))
            .map((f) =>
              [
                // tagsOf leaves out the first character.
                f.slice(5, f.indexOf("|")),
                ...["One", "Old", "Two", "New", "Third"].filter((t) =>
                  f.includes(`\u0003${t}`),
                ),
                ...["PNGfirst", "PNGsecond", "only here"].filter((t) =>
                  f.includes(t),
                ),
              ].join(" "),
            ),
        );
      const about = (edit: (all: Chapter[]) => Chapter[]) =>
        chapters((f) => f.setChapters(edit(f.getChapters())));
      expect({
        renamed: await about(([one, two]) => [one, { ...two, title: "New" }]),
        removed: await about(([, two]) => [two]),
        added: await about((all) => [
          ...all,
          { startTimeMs: 2000, endTimeMs: 3000, title: "Third" },
        ]),
        cleared: await about(() => []),
      }).toStrictEqual({
        renamed: [
          ["1 One PNGfirst", "2 New"],
          ["1 Old only here", "2 New PNGsecond"],
        ],
        removed: [["2 Two"], ["2 Two PNGsecond"]],
        added: [
          ["1 One PNGfirst", "2 Two", "hap2 Third"],
          ["1 Old only here", "2 Two PNGsecond", "hap2 Third"],
        ],
        // The second tag held nothing else.
        cleared: [[]],
      });
    });

    // Programs name some fields differently: the album artist is TPE2 or a
    // TXXX frame called "ALBUM ARTIST". It is one field all the same.
    const named = text("TXXX", "ALBUM ARTIST\0First");
    const standard = text("TPE2", "Second");

    it(`[${backend}] the first tag's value is shown whichever name it uses`, async () => {
      const tl = await init();
      const shown: unknown[] = [];
      for (const format of FORMATS) {
        const audio = await audioOf(format);
        const read = async (...tags: Frame[][]) => {
          const file = await tl.open(
            cat(...tags.map((frames) => id3v2(frames)), audio),
          );
          try {
            return [
              file.getProperty("albumArtist"),
              file.properties().albumArtist,
            ];
          } finally {
            file.dispose();
          }
        };
        const title = text("TIT2", "T");
        shown.push([
          format,
          await read([title, named], [standard]),
          await read(
            [title, text("TPE2", "First")],
            [text("TXXX", "ALBUM ARTIST\0Second")],
          ),
          // An empty value hides nothing.
          await read([title, text("TXXX", "ALBUM ARTIST\0")], [standard]),
          await read(
            [title, text("TPE2", "")],
            [text("TXXX", "ALBUM ARTIST\0Second")],
          ),
          await read([title], [standard]),
        ]);
      }
      expect(shown).toStrictEqual(
        FORMATS.map((format) => [
          format,
          ...["First", "First", "Second", "Second", "Second"].map((value) => [
            [value],
            [value],
          ]),
        ]),
      );
    });

    it(`[${backend}] writing back what was read changes neither tag's value`, async () => {
      const tl = await init();
      const source = cat(
        id3v2([text("TIT2", "T"), named]),
        id3v2([standard, text("TALB", "Album")]),
        await audioOf("mp3"),
      );
      const values = async (edit: (file: AudioFile) => void) =>
        tagsOf(await edited(tl, source, edit)).map((frames) =>
          frames
            .filter((f) => /ALBUM ARTIST|TPE2/.test(f))
            .map((f) => f.replace(/.*[|=]/, "")),
        );
      expect([
        await values(() => {}),
        await values((f) => f.tag().setTitle("New")),
        await values((f) => f.setProperties(f.properties())),
      ]).toStrictEqual([
        [["First"], ["Second"]],
        [["First"], ["Second"]],
        [["First"], ["Second"]],
      ]);
    });

    it(`[${backend}] writing back a value only the second tag has does not copy it`, async () => {
      const tl = await init();
      const second = id3v2([named, text("TALB", "Album")]);
      const bytes = await edited(
        tl,
        cat(id3v2([text("TIT2", "T")]), second, await audioOf("mp3")),
        (f) => f.setProperties(f.properties()),
      );
      expect(tagsOf(bytes)).toStrictEqual([
        ["TIT2=T"],
        ["TXXX=ALBUM ARTIST|First", "TALB=Album"],
      ]);
    });

    const ufid = (id: string): Frame => [
      "UFID",
      enc.encode(`http://musicbrainz.org\0${id}`),
    ];
    const comment = (language: string, value: string): Frame => [
      "COMM",
      enc.encode(`\u0003${language}\0${value}`),
    ];
    const title = text("TIT2", "T");
    /** Two tags, a property and what it reads as: the first tag's value. */
    const SHAPES: Record<string, [Frame[], Frame[], string, string[]]> = {
      "a recording ID as UFID and as TXXX": [
        [title, ufid("AAAA")],
        [text("TXXX", "MUSICBRAINZ_TRACKID\0BBBB")],
        "MUSICBRAINZ_TRACKID",
        ["AAAA"],
      ],
      "a recording ID as Picard's TXXX and as UFID": [
        [title, text("TXXX", "MusicBrainz Track Id\0AAAA")],
        [ufid("BBBB")],
        "MUSICBRAINZ_TRACKID",
        ["AAAA"],
      ],
      "both forms of the ID in the second tag alone": [
        [title],
        [ufid("AAAA"), text("TXXX", "MUSICBRAINZ_TRACKID\0BBBB")],
        "MUSICBRAINZ_TRACKID",
        ["AAAA", "BBBB"],
      ],
      "a producer as a credit and as TXXX": [
        [title, text("TIPL", "producer\0A")],
        [text("TXXX", "PRODUCER\0B")],
        "PRODUCER",
        ["A"],
      ],
      "a total of its own, and one in the number": [
        [title, text("TXXX", "TRACKTOTAL\u000014")],
        [text("TRCK", "9/14")],
        "TRACKTOTAL",
        ["14"],
      ],
      "a total in the number, and one of its own": [
        [title, text("TRCK", "9/14")],
        [text("TRCK", "9"), text("TXXX", "TOTALTRACKS\u000014")],
        "TRACKNUMBER",
        ["9/14"],
      ],
      "an empty standard name beside a filled other one": [
        [title, text("TPE2", ""), text("TXXX", "ALBUM ARTIST\0First")],
        [text("TPE2", "Second")],
        "ALBUMARTIST",
        ["First"],
      ],
    };

    it(`[${backend}] no write-back of what was read loses a value of either tag`, async () => {
      const tl = await init();
      const results: unknown[] = [];
      const expected: unknown[] = [];
      for (const [name, [first, second, key, value]] of Object.entries(
        SHAPES,
      )) {
        const source = cat(id3v2(first), id3v2(second), await audioOf("mp3"));
        const file = await tl.open(source.slice());
        const read = file.getProperty(key);
        file.dispose();
        const saved = Buffer.from(
          await edited(tl, source, (f) => f.setProperties(f.properties())),
        );
        results.push([
          name,
          read,
          saved.includes(Buffer.from(id3v2(second))),
          // A total may move into the number; its digits stay.
          value.filter((v) => !saved.toString("latin1").includes(v)),
        ]);
        expected.push([name, value, true, []]);
      }
      expect(results).toStrictEqual(expected);
    });

    it(`[${backend}] an empty field of a later tag is not shown, and stays`, async () => {
      const tl = await init();
      const second = id3v2([text("TPUB", ""), text("TALB", "Album")]);
      const source = cat(id3v2([title]), second, await audioOf("mp3"));
      const file = await tl.open(source.slice());
      const read = Object.keys(file.properties()).sort();
      file.dispose();
      const saved = Buffer.from(
        await edited(tl, source, (f) => f.setProperties(f.properties())),
      );
      expect([read, saved.includes(Buffer.from(second))]).toStrictEqual([
        ["album", "title"],
        true,
      ]);
    });

    it(`[${backend}] an empty field every tag holds is written back as it was`, async () => {
      const tl = await init();
      const empty = text("TXXX", "ALBUM ARTIST\0");
      const second = id3v2([empty, text("TALB", "Album")]);
      const saved = Buffer.from(
        await edited(
          tl,
          cat(id3v2([title, empty]), second, await audioOf("mp3")),
          (f) => f.setProperties(f.properties()),
        ),
      );
      expect(saved.includes(Buffer.from(second))).toBe(true);
    });

    it(`[${backend}] a moved chapter keeps the title a second tag gives it`, async () => {
      const tl = await init();
      const chapter = (id: string, ...frames: Frame[]): Frame => [
        "CHAP",
        cat(
          enc.encode(`${id}\0`),
          Uint8Array.from([0, 0, 0, 0, 0, 0, 4, 0]),
          new Uint8Array(8).fill(0xff),
          id3v2(frames).subarray(10),
        ),
      ];
      const first = id3v2([title, chapter("a", text("TIT2", "One"))]);
      const saved = await edited(
        tl,
        cat(
          first,
          id3v2([chapter("b", text("TIT2", "Own"))]),
          await audioOf("mp3"),
        ),
        (f) =>
          f.setChapters(
            f.getChapters().map((c) => ({
              ...c,
              startTimeMs: 500,
              endTimeMs: 1500,
            })),
          ),
      );
      const [, , , , , , a, b, c, d] = saved;
      const size = 10 + ((a << 21) | (b << 14) | (c << 7) | d);
      const file = await tl.open(saved.slice(size));
      const [{ startTimeMs, endTimeMs, title: kept }] = file.getChapters();
      file.dispose();
      expect([startTimeMs, endTimeMs, kept]).toStrictEqual([500, 1500, "Own"]);
    });

    it(`[${backend}] an empty field written back hides no value of a later tag`, async () => {
      const tl = await init();
      const kept = async (first: Frame, second: Frame) => {
        const later = id3v2([second, text("TALB", "Album")]);
        const saved = await edited(
          tl,
          cat(id3v2([text("TPE1", "A"), first]), later, await audioOf("mp3")),
          (f) => f.setProperties(f.properties()),
        );
        return Buffer.from(saved).includes(Buffer.from(later));
      };
      expect([
        // A genre number outside the list reads as no genre.
        await kept(text("TCON", ""), text("TCON", "200")),
        await kept(text("TIT2", ""), ["TIT2", enc.encode("\u0001secret"), 4]),
      ]).toStrictEqual([true, true]);
    });

    it(`[${backend}] a later tag's protected frame is not shown as text`, async () => {
      const tl = await init();
      const second = id3v2([["TIT2", enc.encode("\u0007\u0003Grouped"), 0x40]]);
      const source = cat(
        id3v2([text("TPE1", "A")]),
        second,
        await audioOf("mp3"),
      );
      const file = await tl.open(source.slice());
      const shown = file.properties();
      file.dispose();
      const saved = Buffer.from(
        await edited(tl, source, () => {}, { id3v1: "write" }),
      );
      expect([
        shown,
        saved.includes(Buffer.from(second)),
        saved.subarray(-125, -95).toString("latin1").replaceAll("\0", ""),
      ]).toStrictEqual([{ artist: ["A"] }, true, ""]);
    });

    it(`[${backend}] a genre number only a later tag holds gets no rival from ID3v1`, async () => {
      const tl = await init();
      const v1 = new Uint8Array(128);
      v1.set(enc.encode("TAGT"));
      v1[127] = 17;
      const audio = (await audioOf("mp3")).slice(0, 40_000);
      const saved = await edited(
        tl,
        cat(id3v2([title]), id3v2([text("TCON", "200")]), audio, v1),
        (f) => f.setProperty("artist", "New"),
        { id3v1: "write" },
      );
      expect(tagsOf(saved)).toStrictEqual([
        ["TIT2=T", "TPE1=New"],
        ["TCON=200"],
      ]);
    });

    const picture = (mark: string, type: "FrontCover" | "BackCover") => ({
      mimeType: "image/png",
      data: enc.encode(`\u0089PNG${mark}`),
      type,
      description: "",
    });
    const secret: Frame = ["APIC", enc.encode("\u0001secretsecretsecret"), 4];

    it(`[${backend}] an added picture leaves every other picture alone`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      const second = id3v2([secret, cover(3, "two")]);
      const marks = (bytes: Uint8Array) =>
        tagsOf(bytes).map((frames) =>
          frames
            .filter((f) => f.startsWith("APIC"))
            .map((f) => /secret$|PNG.*$/.exec(f)?.[0] ?? f)
            .sort((x, y) => x.localeCompare(y)),
        );
      const source = cat(id3v2([title, cover(3, "one")]), second, audio);
      const back = await edited(tl, source, (f) =>
        f.addPicture(picture("new", "BackCover")),
      );
      const front = await edited(tl, source, (f) =>
        f.addPicture(picture("new", "FrontCover")),
      );
      expect([
        Buffer.from(back).includes(Buffer.from(second)),
        marks(back),
        marks(front),
      ]).toStrictEqual([
        true,
        [
          ["PNGnew", "PNGone"],
          ["PNGtwo", "secret"],
        ],
        [
          ["PNGnew", "PNGone"],
          ["PNGnew", "PNGtwo", "secret"],
        ],
      ]);
      const file = await tl.open(cat(id3v2([title, secret]), second, audio));
      try {
        file.addPicture(picture("new", "BackCover"));
        expect(file.save()).toBe(true);
        expect(marks(file.getFileBuffer())).toStrictEqual([
          ["PNGnew", "secret"],
          ["PNGtwo", "secret"],
        ]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] pictures written back as read change nothing`, async () => {
      const tl = await init();
      const jpg = (mime: string): Frame => [
        "APIC",
        cat(enc.encode(`\0${mime}\0\u0003\0`), enc.encode("one")),
      ];
      const second = id3v2([cover(3, "two")]);
      const kept = await Promise.all(
        ["image/jpg", "image/jpeg ", "IMAGE/JPEG"].map(async (mime) => {
          const saved = await edited(
            tl,
            cat(id3v2([title, jpg(mime)]), second, await audioOf("mp3")),
            (f) => f.setPictures(f.getPictures()),
          );
          return Buffer.from(saved).includes(Buffer.from(second));
        }),
      );
      expect(kept).toStrictEqual([true, true, true]);
    });

    it(`[${backend}] clearing and replacing pictures reaches an APEv2 cover`, async () => {
      const tl = await init();
      const u32 = (n: number) =>
        Uint8Array.from([0, 8, 16, 24].map((shift) => (n >>> shift) & 0xff));
      const value = enc.encode("c.png\0PNGape");
      const body = cat(
        u32(value.length),
        u32(2),
        enc.encode("Cover Art (Front)\0"),
        value,
      );
      const frame = (flags: number) =>
        cat(
          enc.encode("APETAGEX"),
          u32(2000),
          u32(body.length + 32),
          u32(1),
          u32(flags),
          new Uint8Array(8),
        );
      const source = cat(
        id3v2([title, cover(3, "one")]),
        id3v2([cover(3, "two")]),
        await audioOf("mp3"),
        frame(0xa0000000),
        body,
        frame(0x80000000),
      );
      const left = async (edit: (f: AudioFile) => void) => {
        const saved = Buffer.from(await edited(tl, source, edit));
        return ["one", "two", "ape", "new"].filter((mark) =>
          saved.includes(`PNG${mark}`),
        );
      };
      expect([
        await left((f) => f.removePictures()),
        await left((f) => f.setPictures([picture("new", "FrontCover")])),
      ]).toStrictEqual([[], ["new"]]);
    });

    // taglib-mfmy.49.7 (Charles, 2026-12-19: keep): each picture type is one
    // field, so a front cover in a later tag goes with the shown one, also when
    // it differs; an edit of another type leaves it.
    it(`[${backend}] a later tag's front cover goes with the shown one`, async () => {
      const tl = await init();
      const source = cat(
        id3v2([title, cover(3, "one"), cover(4, "back")]),
        id3v2([cover(3, "two")]),
        await audioOf("mp3"),
      );
      const covers = (bytes: Uint8Array) =>
        tagsOf(bytes).map((frames) =>
          frames
            .filter((f) => f.startsWith("APIC"))
            .map((f) => /PNG.*$/.exec(f)?.[0] ?? f)
            .sort((x, y) => x.localeCompare(y)),
        );
      const replaced = await edited(tl, source, (f) =>
        replaceAudioFilePictureByType(f, picture("new", "FrontCover")),
      );
      const otherType = await edited(tl, source, (f) =>
        f.setPictures(f.getPictures().filter((p) => p.type !== "BackCover")),
      );
      const removed = await edited(tl, source, (f) =>
        f.setPictures(f.getPictures().filter((p) => p.type !== "FrontCover")),
      );
      expect([
        covers(replaced),
        covers(otherType),
        covers(removed),
      ]).toStrictEqual([
        [["PNGback", "PNGnew"], ["PNGnew"]],
        [["PNGone"], ["PNGtwo"]],
        // The second tag, left with nothing, is not written back.
        [["PNGback"]],
      ]);
    });

    it(`[${backend}] chapters change beside a protected one in a later tag`, async () => {
      const tl = await init();
      const times = (start: number) =>
        Uint8Array.from([0, 0, start, 0, 0, 0, start + 1, 0]);
      const chapter = (
        id: string,
        start: number,
        name: string,
        flags = 0,
        ...more: Frame[]
      ): Frame => [
        "CHAP",
        cat(
          enc.encode(`${id}\0`),
          times(start),
          new Uint8Array(8).fill(0xff),
          id3v2([text("TIT2", name), ...more]).subarray(10),
        ),
        flags,
      ];
      const later = [
        chapter("ac0", 0, "One"),
        chapter("ac1", 4, "Locked", 4),
        chapter("ac2", 8, "Two", 0, secret),
      ];
      const marks = ["One", "New", "Locked", "Two", "secret"];
      const about = async (edit: (all: Chapter[]) => Chapter[]) =>
        tagsOf(
          await edited(
            tl,
            cat(id3v2([title]), id3v2(later), await audioOf("mp3")),
            (f) => f.setChapters(edit(f.getChapters())),
          ),
        ).map((frames) =>
          marks.filter((mark) => frames.some((f) => f.includes(mark))),
        );
      expect({
        renamed: await about(([one, ...more]) => [
          { ...one, title: "New" },
          ...more,
        ]),
        cleared: await about(() => []),
      }).toStrictEqual({
        renamed: [["New"], ["New", "Locked", "Two", "secret"]],
        // What cannot be read is never shown, so it is not cleared either.
        cleared: [[], ["Locked", "Two", "secret"]],
      });
    });

    it(`[${backend}] a protected frame of a later tag changes nothing beside it`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      const grouped = (id: string, value: string): Frame => [
        id,
        enc.encode(`\u0007\u0003${value}`),
        0x40,
      ];
      const about = async (
        tags: Frame[][],
        edit: (f: AudioFile) => void = () => {},
      ) => {
        const source = cat(...tags.map((frames) => id3v2(frames)), audio);
        const file = await tl.open(source.slice());
        const { genre } = file.properties();
        file.dispose();
        const bytes = Buffer.from(await edited(tl, source, edit));
        return [
          genre?.[0],
          ["Jazz", "PGroup", "Psecret", "98765", "Performer"].filter((mark) =>
            bytes.includes(mark),
          ),
        ];
      };
      const locked: Frame = ["TIT2", enc.encode("\u0001Psecret"), 4];
      expect({
        genre: await about([
          [title],
          [grouped("TCON", "PGroup")],
          [text("TCON", "Jazz")],
        ]),
        number: await about(
          [[title], [grouped("TRCK", "PGroup"), total("98765")]],
          (f) => f.setProperties({ trackNumber: ["9"] }),
        ),
        title: await about([[title], [locked, text("TIT2", "b")]], (f) =>
          f.setProperties({ title: ["New"] }),
        ),
        performer: await about(
          [
            [title],
            [grouped("TMCL", "PGroup"), text("TXXX", "PERFORMER:GUITAR\0Old")],
          ],
          (f) => f.setProperty("PERFORMER:GUITAR", "Performer"),
        ),
      }).toStrictEqual({
        genre: ["Jazz", ["Jazz", "PGroup"]],
        number: [undefined, ["PGroup", "98765"]],
        title: [undefined, ["Psecret"]],
        performer: [undefined, ["PGroup", "Performer"]],
      });
    });

    it(`[${backend}] chapters that share an ID in a later tag survive an edit of another`, async () => {
      const tl = await init();
      const chapter = (id: string, start: number, name: string): Frame => [
        "CHAP",
        cat(
          enc.encode(`${id}\0`),
          Uint8Array.from([0, 0, start, 0, 0, 0, start + 1, 0]),
          new Uint8Array(8).fill(0xff),
          id3v2([text("TIT2", name)]).subarray(10),
        ),
      ];
      const marks = ["One", "Two", "Three", "New"];
      const about = async (
        first: Frame[],
        second: Frame[],
        edit: (all: Chapter[]) => Chapter[],
      ) =>
        tagsOf(
          await edited(
            tl,
            cat(id3v2(first), id3v2(second), await audioOf("mp3")),
            (f) => f.setChapters(edit(f.getChapters())),
          ),
        ).map((frames) =>
          marks.filter((mark) => frames.some((f) => f.includes(mark))),
        );
      const one = chapter("ac0", 0, "One");
      const rest = [chapter("axx", 4, "Two"), chapter("axx", 8, "Three")];
      expect({
        hidden: await about([one], [one, ...rest], ([c]) => [
          { ...c, title: "New" },
        ]),
        shown: await about([one, ...rest], [one, ...rest], ([c, two]) => [
          c,
          two,
        ]),
        added: await about([one], [one, ...rest], ([c]) => [
          c,
          { ...c, startTimeMs: 3000, endTimeMs: 4000, title: "New" },
        ]),
      }).toStrictEqual({
        hidden: [["New"], ["Two", "Three", "New"]],
        shown: [
          ["One", "Two"],
          ["One", "Two"],
        ],
        added: [
          ["One", "New"],
          ["One", "Two", "Three", "New"],
        ],
      });
    });

    // taglib-mfmy.49.2: in a later tag that holds copies, too.
    it(`[${backend}] a chapter moved past another of its ID keeps its frames in a later tag`, async () => {
      const tl = await init();
      const chapter = (start: number, name: string, mark: string): Frame => [
        "CHAP",
        cat(
          enc.encode("same\0"),
          Uint8Array.from([0, 0, start, 0, 0, 0, start + 1, 0]),
          new Uint8Array(8).fill(0xff),
          id3v2([text("TIT2", name), text("TPE1", mark)]).subarray(10),
        ),
      ];
      const both = [chapter(0, "Alpha", "early"), chapter(4, "Beta", "late")];
      const saved = await edited(
        tl,
        cat(id3v2(both), id3v2([title, ...both]), await audioOf("mp3")),
        (f) =>
          f.setChapters(
            f
              .getChapters()
              .map((c, i) =>
                i === 0 ? { ...c, startTimeMs: 20_000, endTimeMs: 21_000 } : c,
              ),
          ),
      );
      const pairs = tagsOf(saved).map((frames) =>
        frames
          .filter((f) => f.startsWith("CHAP"))
          .map((f) => [f.includes("Alpha"), f.includes("early")]),
      );
      // Each chapter keeps its own title and mark, in both tags.
      expect(pairs.flat().every(([a, b]) => a === b)).toBe(true);
      expect(pairs.map((chapters) => chapters.length)).toStrictEqual([2, 2]);
    });

    it(`[${backend}] tags that state the same many fields read in good time`, async () => {
      const tl = await init();
      const many = (count: number) =>
        id3v2(
          Array.from({ length: count }, (_, i) => text("TXXX", `K${i}\0v`)),
        );
      const source = cat(many(10_000), many(1990), await audioOf("mp3"));
      const start = performance.now();
      const file = await tl.open(source);
      file.properties();
      file.setProperty("title", "New");
      file.dispose();
      // 27 s when the fields were listed anew for every one of them.
      expect(performance.now() - start).toBeLessThan(10_000);
    });

    it(`[${backend}] a raw frame write reaches the first tag`, async () => {
      const tl = await init();
      const about = async (second: Frame[], edit: (f: AudioFile) => void) =>
        tagsOf(
          await edited(
            tl,
            cat(id3v2([title]), id3v2(second), await audioOf("mp3")),
            edit,
          ),
        );
      expect([
        await about([comment("XXX", "hello")], (f) =>
          f.setId3v2Frames("COMM", [comment("eng", "hello")[1]]),
        ),
        await about([named], (f) =>
          f.setId3v2Frames("TPE2", [text("TPE2", "New")[1]]),
        ),
      ]).toStrictEqual([
        [["TIT2=T", "COMM=eng|hello"], ["COMM=eng|hello"]],
        [["TIT2=T", "TPE2=New"], ["TPE2=New"]],
      ]);
    });

    it(`[${backend}] chapter edits reach a second tag that names them otherwise`, async () => {
      const tl = await init();
      const chapter = (
        id: string,
        start: number,
        ...frames: Frame[]
      ): Frame => [
        "CHAP",
        cat(
          enc.encode(`${id}\0`),
          ...[start, start + 1000, 0xffffffff, 0xffffffff].map((n) =>
            Uint8Array.from(
              [24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff),
            ),
          ),
          id3v2(frames).subarray(10),
        ),
      ];
      const about = async (
        first: Frame[],
        second: Frame[],
        edit: (all: Chapter[]) => Chapter[],
      ) =>
        tagsOf(
          await edited(
            tl,
            cat(
              id3v2([title, ...first]),
              id3v2([text("TALB", "A"), ...second]),
              await audioOf("mp3"),
            ),
            (f) => f.setChapters(edit(f.getChapters())),
          ),
        ).map((frames) =>
          frames
            .filter((f) => f.startsWith("CHAP"))
            .map((f) =>
              [
                f.slice(5, f.indexOf("|")),
                ...["One", "Two", "New", "Own", "PNGsecond"].filter((t) =>
                  f.includes(t),
                ),
              ].join(" "),
            )
            // Their place in the tag says nothing.
            .sort(),
        );
      const a = [
        chapter("ach0", 0, text("TIT2", "One")),
        chapter("ach1", 1000, text("TIT2", "Two")),
      ];
      const b = [
        chapter("bch0", 0, text("TIT2", "One"), cover(3, "second")),
        chapter("bch1", 1000, text("TIT2", "Two")),
      ];
      expect({
        renamed: await about(a, b, ([one, two]) => [
          { ...one, title: "New" },
          two,
        ]),
        removed: await about(a, b, ([one]) => [one]),
        replaced: await about(a, b, () => [
          { startTimeMs: 0, endTimeMs: 700, title: "New" },
        ]),
        // "ach1" is the first chapter of the second tag.
        shifted: await about(
          a,
          [
            chapter("ach1", 0, text("TIT2", "One"), cover(3, "second")),
            chapter("ach2", 1000, text("TIT2", "Two")),
          ],
          ([one, two]) => [one, { ...two, title: "New" }],
        ),
        // Two chapters there could be the one renamed: by its start, by its ID.
        twofold: await about(
          a,
          [
            chapter("ach1", 5000, text("TIT2", "Own")),
            chapter("bch0", 0, text("TIT2", "One")),
            chapter("bch1", 1000, text("TIT2", "Two")),
          ],
          ([one, two]) => [one, { ...two, title: "New" }],
        ),
        // The caller names a chapter as one only the second tag has.
        taken: await about(
          [a[0]],
          [a[0], chapter("ach9", 5000, text("TIT2", "Own"))],
          (all) => [
            ...all,
            { id: "ach9", startTimeMs: 1000, endTimeMs: 2000, title: "New" },
          ],
        ),
        // The second tag has a chapter by the name a new one would get.
        added: await about(
          [chapter("chap0", 0, text("TIT2", "One"))],
          [
            chapter("chap0", 0, text("TIT2", "One")),
            chapter("chap1", 5000, text("TIT2", "Own"), cover(3, "second")),
          ],
          (all) => [
            ...all,
            { startTimeMs: 1000, endTimeMs: 2000, title: "New" },
          ],
        ),
      }).toStrictEqual({
        renamed: [
          ["ch0 New", "ch1 Two"],
          ["ch0 New PNGsecond", "ch1 Two"],
        ],
        removed: [["ch0 One"], ["ch0 One PNGsecond"]],
        replaced: [["hap0 New"], ["hap0 New"]],
        shifted: [
          ["ch0 One", "ch1 New"],
          ["ch1 One PNGsecond", "ch2 New"],
        ],
        twofold: [
          ["ch0 One", "ch1 New"],
          ["ch0 One", "ch1 New", "ch1 Own"],
        ],
        taken: [
          ["ch0 One", "ch9 New"],
          ["ch0 One", "ch9 New"],
        ],
        added: [
          ["hap0 One", "hap2 New"],
          ["hap0 One", "hap1 Own PNGsecond", "hap2 New"],
        ],
      });
    });

    it(`[${backend}] tags of many frames open in good time`, async () => {
      const tl = await init();
      const many = (count: number, mark: string): Frame[] =>
        Array.from({ length: count }, (_, i) => [
          "PRIV",
          enc.encode(`${mark}${i}\0x`),
        ]);
      const source = cat(
        id3v2(many(10_000, "a")),
        id3v2(many(1900, "b")),
        await audioOf("mp3"),
      );
      const start = performance.now();
      (await tl.open(source)).dispose();
      // 18 s when the first tag was searched for every frame of the second.
      expect(performance.now() - start).toBeLessThan(1500);
    });

    const producer = (value: string) => text("TXXX", `PRODUCER\0${value}`);
    const total = (value: string) => text("TXXX", `TRACKTOTAL\0${value}`);
    const number = (value: string) => text("TRCK", value);

    it(`[${backend}] three tags with an empty producer open, read and survive`, async () => {
      const tl = await init();
      const tags = [
        id3v2([title, producer("")]),
        id3v2([text("TIPL", "producer\0,")]),
        id3v2([producer("B")]),
      ];
      const source = cat(...tags, await audioOf("mp3"));
      const saved = Buffer.from(await edited(tl, source));
      // TagLib writes the first tag; the others keep their bytes.
      expect([
        tagsOf(saved)[0],
        ...tags.slice(1).map((tag) => saved.includes(Buffer.from(tag))),
      ]).toStrictEqual([["TIT2=T", "TXXX=PRODUCER|"], true, true]);
    });

    it(`[${backend}] a FLAC file keeps what it read back when its ID3 tags go`, async () => {
      const tl = await init();
      const source = cat(
        id3v2([title]),
        id3v2([text("TCOM", "Composer"), named, text("TXXX", "MOOD2\0Calm")]),
        await audioOf("flac"),
      );
      for (const saveBetween of [false, true]) {
        const bytes = await edited(tl, source, (file) => {
          file.setProperties(file.properties());
          if (saveBetween) file.save();
          file.stripId3Tags();
        });
        const file = await tl.open(bytes);
        try {
          expect([
            file.getProperty("composer"),
            file.getProperty("albumArtist"),
            file.getProperty("MOOD2"),
          ]).toStrictEqual([["Composer"], ["First"], ["Calm"]]);
        } finally {
          file.dispose();
        }
      }
    });

    it(`[${backend}] totals the tags store differently read and change as one`, async () => {
      const tl = await init();
      const about = async (
        first: Frame[],
        second: Frame[],
        edit?: (f: AudioFile) => void,
      ) => {
        const source = cat(
          id3v2([title, ...first]),
          id3v2([text("TALB", "A"), ...second]),
          await audioOf("mp3"),
        );
        const bytes = edit ? await edited(tl, source, edit) : source;
        const file = await tl.open(bytes.slice());
        const [shown = ""] = file.getProperty("trackNumber") ?? [];
        const [apart = ""] = file.getProperty("totalTracks") ?? [];
        file.dispose();
        return [
          shown.includes("/") ? shown : `${shown}/${apart}`,
          ...tagsOf(bytes).map((frames) =>
            frames.filter((f) => /TRCK|TOTAL/.test(f)).join(" "),
          ),
        ];
      };
      // With an edit of another field, or nothing would be written.
      const echo = (f: AudioFile) =>
        f.setProperties({ ...f.properties(), composer: ["Edited"] });
      expect({
        firstWins: await about([number("3/12")], [total("14")]),
        echoed: await about([total("16")], [number("9/14")], echo),
        changed: await about([number("3/12")], [total("14")], (f) =>
          f.setProperty("totalTracks", "15"),
        ),
        noNumber: await about([total("14")], [number("0/14")], echo),
        // A total in a number belongs to that number.
        inNumber: await about([number("3")], [number("03/18")], echo),
        ofAnother: await about([number("3")], [number("2/18")], echo),
        // The number goes; the edit states the total it read.
        numberGone: await about([number("3/12")], [number("3/14")], (f) =>
          f.setProperties({ trackNumber: [], totalTracks: ["12"] }),
        ),
        emptyNumber: await about([number(""), total("12")], [], echo),
        emptyTotal: await about(
          [number("3/12"), text("TXXX", "TOTALTRACKS\0")],
          [number("5/14")],
          echo,
        ),
        zeroTotal: await about([number("3/0"), total("0")], [], echo),
        zeroNumber: await about([number("3/12")], [number("3/12")], (f) =>
          f.setProperty("trackNumber", "0/14"),
        ),
        renumbered: await about([number("3/12")], [number("3/14")], (f) =>
          f.setProperty("trackNumber", "4"),
        ),
      }).toStrictEqual({
        firstWins: ["3/12", "TRCK=3/12", "TXXX=TRACKTOTAL|14"],
        echoed: ["9/16", "TXXX=TRACKTOTAL|16", "TRCK=9/14"],
        changed: ["3/15", "TRCK=3/15", "TXXX=TRACKTOTAL|15"],
        noNumber: ["/14", "TXXX=TRACKTOTAL|14", "TRCK=0/14"],
        inNumber: ["3/18", "TRCK=3", "TRCK=03/18"],
        ofAnother: ["3/", "TRCK=3", "TRCK=2/18"],
        numberGone: ["0/12", "TRCK=0/12", "TRCK=0/14"],
        // The empty number is no field of the edit, and stays.
        emptyNumber: ["/12", "TRCK= TXXX=TRACKTOTAL|12", ""],
        emptyTotal: ["3/12", "TRCK=3/12 TXXX=TOTALTRACKS|", "TRCK=5/14"],
        zeroTotal: ["3/0", "TRCK=3/0 TXXX=TRACKTOTAL|0", ""],
        zeroNumber: ["0/14", "TRCK=0/14", "TRCK=0/14"],
        renumbered: ["4/12", "TRCK=4/12", "TRCK=4/14"],
      });
    });

    it(`[${backend}] many fields are written back in good time`, async () => {
      const tl = await init();
      const file = await tl.open(
        cat(
          id3v2([title]),
          id3v2(
            Array.from({ length: 1900 }, (_, i) => text("TXXX", `K${i}\0v`)),
          ),
          await audioOf("mp3"),
        ),
      );
      try {
        const start = performance.now();
        file.setProperties(file.properties());
        expect(performance.now() - start).toBeLessThan(500);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] an edit reaches both tags whichever name each uses`, async () => {
      const tl = await init();
      const source = cat(
        id3v2([text("TIT2", "T"), named]),
        id3v2([standard, text("TALB", "Album")]),
        await audioOf("mp3"),
      );
      const about = async (values: string[]) =>
        tagsOf(
          await edited(tl, source, (f) =>
            f.setProperties({ albumArtist: values }),
          ),
        ).map((frames) =>
          frames.filter((f) => /ALBUM ARTIST|TPE2/.test(f)).sort(),
        );
      expect([await about(["New"]), await about([])]).toStrictEqual([
        [["TPE2=New"], ["TPE2=New"]],
        [[], []],
      ]);
    });

    it(`[${backend}] an APEv2 tag's standard name does not replace the ID3v2 value`, async () => {
      const tl = await init();
      const u32 = (n: number) =>
        Uint8Array.from([0, 8, 16, 24].map((shift) => (n >> shift) & 0xff));
      const value = enc.encode("Second");
      const body = cat(
        u32(value.length),
        u32(0),
        enc.encode("Album Artist\0"),
        value,
      );
      const ape = cat(
        body,
        enc.encode("APETAGEX"),
        u32(2000),
        u32(body.length + 32),
        u32(1),
        new Uint8Array(12),
      );
      const audio = await audioOf("mp3");
      const file = await tl.open(
        cat(id3v2([text("TIT2", "T"), named]), audio, ape),
      );
      const read = file.getProperty("albumArtist");
      file.dispose();
      expect(read).toStrictEqual(["First"]);
    });

    it(`[${backend}] an edit of a later tag unpacks no more than its limit`, async () => {
      const tl = await init();
      const packed = cat(
        syncsafe(40_000_000),
        deflateSync(new Uint8Array(40_000_000)),
      );
      const frames = Array.from({ length: 60 }, () => {
        const header = cat(enc.encode("PRIV"), syncsafe(packed.length));
        return cat(header, Uint8Array.of(0, 0x09), packed);
      });
      const album = id3v2([text("TALB", "Album")]).subarray(10);
      const body = cat(album, ...frames);
      const second = cat(
        enc.encode("ID3"),
        Uint8Array.of(4, 0, 0),
        syncsafe(body.length),
        body,
      );
      const file = await tl.open(
        cat(
          id3v2([text("TIT2", "T"), text("TALB", "Album")]),
          second,
          await audioOf("mp3"),
        ),
      );
      try {
        file.setProperty("album", "New");
        const start = performance.now();
        expect(file.save()).toBe(true);
        // 7 s when each frame had a limit of its own.
        expect(performance.now() - start).toBeLessThan(5000);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] an empty first tag hides and loses nothing`, async () => {
      const tl = await init();
      for (const format of FORMATS) {
        const second = id3v2(SECOND);
        const source = cat(id3v2([]), second, await audioOf(format));
        const file = await tl.open(source.slice());
        const shown = file.getId3v2Frames("TALB").length;
        file.dispose();
        const bytes = await edited(tl, source);
        expect([
          format,
          shown,
          Buffer.from(bytes).includes(Buffer.from(second)),
        ]).toStrictEqual([format, 1, true]);
      }
    });

    it(`[${backend}] a later tag with an extended header is shown and edited`, async () => {
      const tl = await init();
      // Its size counts itself in ID3v2.4, and does not in ID3v2.3.
      const headers = {
        3: Uint8Array.of(0, 0, 0, 6, 0, 0, 0, 0, 0, 0),
        4: Uint8Array.of(0, 0, 0, 6, 1, 0),
      };
      for (const version of [3, 4] as const) {
        const bare = id3v2(
          [latin1("TALB", "Album"), latin1("TCOM", "Composer")],
          0,
          version,
        );
        const body = cat(headers[version], bare.subarray(10));
        const second = cat(
          enc.encode("ID3"),
          Uint8Array.of(version, 0, 0x40),
          syncsafe(body.length),
          body,
        );
        const source = cat(id3v2(FIRST), second, await audioOf("mp3"));
        const untouched = await edited(tl, source);
        expect(Buffer.from(untouched).includes(Buffer.from(second))).toBe(true);
        const bytes = await edited(tl, source, (file) => {
          expect(file.getProperty("composer")).toStrictEqual(["Composer"]);
          file.setProperty("album", "New");
        });
        // The edited album is the first tag's own now, beside the later one's.
        expect(
          tagsOf(bytes).map((frames) =>
            frames.filter((f) => /TALB|TCOM/.test(f)).sort(),
          ),
        ).toStrictEqual([["TALB=New"], ["TALB=New", "TCOM=Composer"]]);
      }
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
