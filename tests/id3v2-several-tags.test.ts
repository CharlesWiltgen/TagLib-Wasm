/**
 * @fileoverview Files that start with several ID3v2 tags (taglib-mfmy.36,
 * taglib-mfmy.85). TagLib reads the first and overwrites the rest on every save.
 * Here they are folded into the first at open: the first that holds a field is
 * the one shown for it, a save without a change to the ID3v2 content writes the
 * tags back as they were, and one with a change writes one tag (owner rulings
 * 2026-12-21). Expectations are read from the saved bytes.
 */

import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { Chapter } from "../src/index.ts";
import { clearTags } from "../src/simple/index.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { id3v2End } from "../src/taglib/metadata-extent.ts";
import { replaceAudioFilePictureByType } from "../src/taglib/audio-file-surface.ts";
import { cpuTime, expectThrows } from "./_assert-helpers.ts";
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

      it(`[${backend}] ${format}: an edit leaves one tag holding every value`, async () => {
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
        // The second tag folds into the first (taglib-mfmy.85).
        expect(tagsOf(bytes).map((frames) => [...frames].sort())).toStrictEqual(
          [
            [
              "APIC=image/png|\u0003|\u00c2\u0089PNGfront",
              "PRIV=wner|\u0001\u0002data",
              "TALB=Album",
              "TIT2=New",
              "TPE1=Other",
              "TXXX=Custom|Value",
            ],
          ],
        );
      });
    }

    it(`[${backend}] an edit of a field only the second tag holds changes it`, async () => {
      const tl = await init();
      const bytes = await edited(
        tl,
        cat(id3v2(FIRST), id3v2(SECOND), await audioOf("mp3")),
        (file) => file.setProperty("album", "New Album"),
        { id3v1: "remove" },
      );
      expect(
        tagsOf(bytes).map((frames) =>
          frames.filter((f) => f.startsWith("TALB")),
        ),
      ).toStrictEqual([["TALB=New Album"]]);
      const reopened = await tl.open(bytes);
      expect(reopened.getProperty("album")).toStrictEqual(["New Album"]);
      reopened.dispose();
    });

    it(`[${backend}] pictures, ratings and chapters of every tag are read and written`, async () => {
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
      const tags = tagsOf(saved);
      const covers = (tag: string[]) =>
        tag
          .filter((line) => line.startsWith("APIC"))
          .map((line) => /(NEWFRONT|front|back)$/.exec(line)?.[1] ?? "")
          .sort();
      expect({
        covers: tags.map(covers),
        chapters: tags.flat().filter((l) => l.startsWith("CHAP")),
        ratings: tags.flat().filter((l) => l.startsWith("POPM")).length,
      }).toStrictEqual({
        covers: [["NEWFRONT", "back"]],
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

    it(`[${backend}] a save that leaves ID3v2 alone keeps the second tag`, async () => {
      const tl = await init();
      const source = cat(id3v2(FIRST), id3v2(SECOND), await audioOf("mp3"));
      for (const options of [{ id3v1: "keep" }, { id3v1: "remove" }] as const) {
        const bytes = await edited(tl, source, () => {}, options);
        expect(
          Buffer.from(bytes).includes(Buffer.from(id3v2(SECOND))),
          JSON.stringify(options),
        ).toBe(true);
      }
      // A save as ID3v2.3 writes the tag anew: one tag, every value.
      const older = await edited(tl, source, () => {}, { id3v2Version: 3 });
      const file = await tl.open(older);
      const read = [
        older[3],
        file.getProperty("album"),
        file.getPictures().length,
      ];
      file.dispose();
      expect([tagsOf(older).length, ...read]).toStrictEqual([
        1,
        3,
        ["Album"],
        1,
      ]);
    });

    it(`[${backend}] an edit of a later tag's field keeps its other frames`, async () => {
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
        // A tag of another version than the first is written in the first's;
        // its date becomes one frame there (taglib-mfmy.85).
        for (const frame of second[version]) {
          const raw = Buffer.from(id3v2([frame], 0, version).subarray(10));
          expect(bytes.includes(raw), `v2.${version} ${frame[0]}`).toBe(
            frame[0] !== "TALB" && frame[0] !== "TYER" && frame[0] !== "TDAT",
          );
        }
        const reopened = await tl.open(new Uint8Array(bytes));
        expect([
          tagsOf(new Uint8Array(bytes)).length,
          reopened.getProperty("album"),
          reopened.getProperty("date"),
        ]).toStrictEqual([
          1,
          ["New"],
          version === 3 ? ["1986-03-25"] : undefined,
        ]);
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
      expect(
        tagsOf(bytes).map((frames) => frames.includes("TALB=New")),
      ).toStrictEqual([true]);
      for (const kept of ["RVAD", "TSIZ", "1986-03-25T10:20"]) {
        expect(Buffer.from(bytes).includes(kept), kept).toBe(true);
      }
      // A frame no other version can state is not written in the first tag's
      // version: the save is refused, naming it (taglib-mfmy.85, ruling 3).
      const refused = await tl.open(cat(id3v2(FIRST), second, audio));
      setAlbum(refused);
      expectThrows(() => refused.save(), "SAVE_REFUSED", "frame XYZ");
      refused.dispose();
    });

    it(`[${backend}] a later ID3v2.3 date reads as one date and goes as older`, async () => {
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
      // The first tag's date wins; the later one goes when the tags fold.
      expect(tagsOf(changed)).toStrictEqual([
        ["TIT2=First", "TPE1=Artist", "TDRC=2001-02-03"],
      ]);
    });

    it(`[${backend}] an edit of one credit or number leaves the others a later tag held`, async () => {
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
      // The roles only the second tag held are given to the first as an edit
      // writes credits (taglib-mfmy.85).
      expect(tagsOf(bytes).map((frames) => new Set(frames))).toStrictEqual([
        new Set([
          "TIPL=producer|P2|ARRANGER|AR|MIX|M",
          "TMCL=guitar|G2|bass|B",
          "TRCK=4/12",
        ]),
      ]);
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
      expect(
        tagsOf(bytes).map((frames) =>
          ["new", "ligne"].map(
            (t) => frames.filter((f) => f.includes(t)).length,
          ),
        ),
      ).toStrictEqual([[1, 1]]);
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
      expect(tagsOf(bytes).map((frames) => new Set(frames))).toStrictEqual([
        new Set(["TIT2=First", "TPE1=Artist", "TALB=New", "TCOM=Composer"]),
      ]);
    });

    it(`[${backend}] unusual forms of a later tag fold into the first`, async () => {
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
        expect(tags.length, name).toBe(1);
        expect(tags[0], name).toContain("TALB=New");
        expect(tags[0], name).toContain("TCOM=secret");
        expect(tags[0], name).toContain("PRIV=|\u0001");
        expect(bytes.includes(Buffer.from("Album")), name).toBe(false);
      }
    });

    it(`[${backend}] bytes of a later tag that cannot be read stay behind the first`, async () => {
      const tl = await init();
      const junk = id3v2([text("TALB", "Album")], 40);
      junk.set(enc.encode("not padding"), junk.length - 20);
      // A last frame that states more bytes than the tag has.
      const cutOff = id3v2([text("TALB", "Album"), text("TCOM", "Composer")]);
      cutOff[Buffer.from(cutOff).indexOf("TCOM") + 7] += 5;
      const unread: Record<string, Uint8Array> = {
        junk: junk.subarray(10 + 10 + 6),
        cutOff: cutOff.subarray(Buffer.from(cutOff).indexOf("TCOM")),
      };
      for (const [name, second] of Object.entries({ junk, cutOff })) {
        const source = cat(id3v2(FIRST), second, await audioOf("mp3"));
        for (const [field, value] of [
          ["artist", "New"],
          ["album", "New"],
        ] as const) {
          const bytes = await edited(tl, source, (file) =>
            file.setProperty(field, value),
          );
          const file = await tl.open(bytes);
          const read = [file.getProperty("album"), file.getProperty(field)];
          file.dispose();
          // What was read is in the one tag; the rest stays right behind it
          // (taglib-mfmy.85, ruling 5).
          const end = 10 + readSyncsafe(bytes, 6);
          expect(
            [
              read,
              Buffer.compare(
                bytes.subarray(end, end + unread[name].length),
                unread[name],
              ),
            ],
            `${name} ${field}`,
          ).toStrictEqual([
            [[field === "album" ? "New" : "Album"], [value]],
            0,
          ]);
        }
      }
    });

    it(`[${backend}] a later tag's other spelling of a field goes as older`, async () => {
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
      expect(tagsOf(bytes)).toStrictEqual([
        ["TIT2=First", "TPE1=Artist", "TALB=Album", "TPE2=New"],
      ]);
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

    it(`[${backend}] clearing fields never drops what a damaged later tag holds`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      const badId: Frame = ["bad!", enc.encode("x")];
      const front = cover(3, "front");
      const named = id3v2([text("TALB", "Album"), badId, front]);
      const frameOf = (each: Frame) => Buffer.from(id3v2([each]).subarray(10));
      // Its size leads nowhere, which stops the reading before the cover.
      const hidden = named.slice();
      hidden[Buffer.from(hidden).indexOf("bad!") + 7] += 1;
      // A size that reaches into the audio.
      const overrun = id3v2([text("TALB", "Album")]);
      overrun.set(syncsafe(readSyncsafe(overrun, 6) + 5000), 6);
      const unread = hidden.subarray(Buffer.from(hidden).indexOf("bad!"));
      const kept = (bytes: Uint8Array, behind: Uint8Array) =>
        Buffer.from(bytes).includes(Buffer.from(cat(behind, audio)));
      // What was read folds into the first tag and is cleared there; the bytes
      // not read stay, and so does the audio (taglib-mfmy.85, ruling 5).
      for (const [name, second, behind] of [
        ["hidden", hidden, unread],
        ["overrun", overrun, new Uint8Array()],
      ] as const) {
        const bytes = await edited(tl, cat(id3v2(FIRST), second, audio), (f) =>
          f.setProperties({ album: [] }),
        );
        expect(kept(bytes, behind), name).toBe(true);
      }
      for (const first of [FIRST, []]) {
        const bytes = await edited(
          tl,
          cat(id3v2(first, 20), hidden, audio),
          (f) => f.setProperties({ title: [], artist: [], album: [] }),
        );
        expect(kept(bytes, unread), JSON.stringify(first)).toBe(true);
        // A frame whose ID is not valid hides none behind it, and stays as well.
        const folded = await edited(
          tl,
          cat(id3v2(first, 20), named, audio),
          (f) => f.setProperties({ title: [], artist: [], album: [] }),
        );
        const tagEnd = 10 + readSyncsafe(folded, 6);
        const own = Buffer.from(folded.subarray(0, tagEnd));
        expect({
          cover: own.includes(frameOf(front)),
          badId: own.includes(frameOf(badId)),
          audio: Buffer.compare(folded.subarray(tagEnd), audio),
        }).toStrictEqual({ cover: true, badId: true, audio: 0 });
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

    it(`[${backend}] a chapter edit keeps what only the second tag's copy held`, async () => {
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
        // The copies of each chapter merge: the first copy's title wins, and
        // what only the second holds moves in (taglib-mfmy.85, ruling 4).
        renamed: [["1 One PNGfirst only here", "2 New PNGsecond"]],
        removed: [["2 Two PNGsecond"]],
        added: [["1 One PNGfirst only here", "2 Two PNGsecond", "hap2 Third"]],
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

    it(`[${backend}] writing back what was read is no edit; another edit folds the tags`, async () => {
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
        // The first tag's spelling wins; the second's goes as older.
        [["First"]],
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
        // Folded, a total and the later number that agrees with it read as one
        // number with its total, "9/14" (taglib-mfmy.85, ruling 2).
        const together = name === "a total of its own, and one in the number";
        expected.push([name, together ? undefined : value, true, []]);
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

    it(`[${backend}] a later tag's chapters go where the first tag has chapters`, async () => {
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
      const file = await tl.open(saved);
      const read = file
        .getChapters()
        .map((c) => [c.startTimeMs, c.endTimeMs, c.title]);
      file.dispose();
      // The first tag with chapters owns the list (taglib-mfmy.85, ruling 4).
      expect([tagsOf(saved).length, read]).toStrictEqual([
        1,
        [[500, 1500, "One"]],
      ]);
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
      const file = await tl.open(saved.slice());
      const genre = file.getProperty("genre");
      file.dispose();
      // "200" names no genre, so ID3v1's shows; the fold keeps both.
      expect([tagsOf(saved), saved[saved.length - 1], genre]).toStrictEqual([
        [["TIT2=T", "TCON=200", "TPE1=New"]],
        17,
        ["Rock"],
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
      // The protected picture moves into the one tag; the front cover the
      // first tag has wins over the second's (taglib-mfmy.85).
      expect([marks(back), marks(front)]).toStrictEqual([
        [["PNGnew", "PNGone", "secret"]],
        [["PNGnew", "PNGone", "secret"]],
      ]);
      const file = await tl.open(cat(id3v2([title, secret]), second, audio));
      try {
        file.addPicture(picture("new", "BackCover"));
        expect(file.save()).toBe(true);
        expect(marks(file.getFileBuffer())).toStrictEqual([
          ["PNGnew", "PNGtwo", "secret"],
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
    it(`[${backend}] a later tag's front cover goes as older than the shown one`, async () => {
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
        // The first tag's front cover wins; the second's goes as older.
        [["PNGback", "PNGnew"]],
        [["PNGone"]],
        [["PNGback"]],
      ]);
    });

    it(`[${backend}] chapters change beside a protected one a later tag held`, async () => {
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
        renamed: [["New", "Locked", "Two", "secret"]],
        // A chapter that cannot be read is never shown, so it is not cleared
        // either. One that is shown goes whole, the picture inside it too, as
        // a removal does (taglib-mfmy.66).
        cleared: [["Locked"]],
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
        // In the one tag, writing the field replaces a protected frame of it,
        // as in any file (Differences from TagLib: encrypted or grouped frames).
        number: [undefined, ["98765"]],
        title: [undefined, []],
        performer: [undefined, ["PGroup", "Performer"]],
      });
    });

    it(`[${backend}] chapters a later tag holds where the first has chapters go as older`, async () => {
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
        // The first tag with chapters owns the list (taglib-mfmy.85, ruling 4).
        hidden: [["New"]],
        shown: [["One", "Two"]],
        added: [["One", "New"]],
      });
    });

    // taglib-mfmy.49.2: copies in a later tag merge into the chapter in the
    // same place among those of their ID.
    it(`[${backend}] a chapter moved past another of its ID keeps its frames when tags fold`, async () => {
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
      // Each chapter keeps its own title and mark.
      expect(pairs.flat().every(([a, b]) => a === b)).toBe(true);
      expect(pairs.map((chapters) => chapters.length)).toStrictEqual([2]);
    });

    it(`[${backend}] tags that state the same many fields read in good time`, async () => {
      const tl = await init();
      const many = (count: number) =>
        id3v2(
          Array.from({ length: count }, (_, i) => text("TXXX", `K${i}\0v`)),
        );
      const source = cat(many(10_000), many(1990), await audioOf("mp3"));
      const start = cpuTime();
      const file = await tl.open(source);
      file.properties();
      file.setProperty("title", "New");
      file.dispose();
      // 27 s when the fields were listed anew for every one of them.
      expect(cpuTime() - start).toBeLessThan(10_000);
    });

    it(`[${backend}] a raw frame write replaces the frames of its ID`, async () => {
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
        [["TIT2=T", "COMM=eng|hello"]],
        // As in a file with one tag: the other spelling of the field stays.
        [["TIT2=T", "TXXX=ALBUM ARTIST|First", "TPE2=New"]],
      ]);
    });

    it(`[${backend}] chapter edits follow the first tag's chapters, whatever the second names`, async () => {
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
        // The first tag owns the list; a later chapter of another ID goes as
        // older, and one of the same ID is the same chapter, whatever its time:
        // what only it holds moves in (taglib-mfmy.85, ruling 4).
        renamed: [["ch0 New", "ch1 Two"]],
        removed: [["ch0 One"]],
        replaced: [["hap0 New"]],
        shifted: [["ch0 One", "ch1 New PNGsecond"]],
        twofold: [["ch0 One", "ch1 New"]],
        taken: [["ch0 One", "ch9 New"]],
        added: [["hap0 One", "hap1 New"]],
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
      const start = cpuTime();
      (await tl.open(source)).dispose();
      // 18 s when the first tag was searched for every frame of the second.
      expect(cpuTime() - start).toBeLessThan(1500);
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

    it(`[${backend}] totals the tags store differently read and change as one, and fold`, async () => {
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
        // Without an edit both tags stay. An edit folds them: what a read
        // showed is in the one tag, and the rest goes as older (taglib-mfmy.85).
        firstWins: ["3/12", "TRCK=3/12", "TXXX=TRACKTOTAL|14"],
        // The first tag holds the pair: the later number is given to it, with
        // the total the read shows.
        echoed: ["9/16", "TRCK=9/16"],
        changed: ["3/15", "TRCK=3/15"],
        noNumber: ["/14", "TXXX=TRACKTOTAL|14"],
        inNumber: ["3/18", "TRCK=3/18"],
        ofAnother: ["3/", "TRCK=3"],
        numberGone: ["0/12", "TRCK=0/12"],
        // The empty number is no field of the edit, and stays.
        emptyNumber: ["/12", "TRCK= TXXX=TRACKTOTAL|12"],
        emptyTotal: ["3/12", "TRCK=3/12 TXXX=TOTALTRACKS|"],
        zeroTotal: ["3/0", "TRCK=3/0 TXXX=TRACKTOTAL|0"],
        zeroNumber: ["0/14", "TRCK=0/14"],
        renumbered: ["4/12", "TRCK=4/12"],
      });
    });

    it(`[${backend}] a field another kind of tag repeats stays in ID3v2 when the tags fold`, async () => {
      const tl = await init();
      const v1 = new Uint8Array(128);
      v1.set(enc.encode("TAGT"));
      v1.set([0, 2, 255], 125);
      const audio = await audioOf("mp3");
      const pairs: Record<string, [Frame[], Frame[]]> = {
        "total first": [[total("12")], [number("2/12")]],
        "another total first": [[total("14")], [number("2")]],
        "number first": [[number("2")], [total("12")]],
      };
      for (const [name, [first, second]] of Object.entries(pairs)) {
        const source = cat(id3v2([title, ...first]), id3v2(second), audio);
        const about = async (behind: Uint8Array) =>
          tagsOf(
            await edited(tl, cat(source, behind), (f) =>
              f.setProperty("composer", "New"),
            ),
          );
        // What ID3v2 holds does not depend on what ID3v1 repeats.
        const alone = await about(new Uint8Array());
        expect(alone[0].join(" "), name).toMatch(/TRCK=2/);
        expect(await about(v1), name).toStrictEqual(alone);
      }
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
        const start = cpuTime();
        file.setProperties(file.properties());
        expect(cpuTime() - start).toBeLessThan(500);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] an edit replaces the field whichever name the first tag uses`, async () => {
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
      // The second tag's TPE2 goes as older when the tags fold.
      expect([await about(["New"]), await about([])]).toStrictEqual([
        [["TPE2=New"]],
        [[]],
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
        const start = cpuTime();
        expect(file.save()).toBe(true);
        // 7 s when each frame had a limit of its own.
        expect(cpuTime() - start).toBeLessThan(5000);
      } finally {
        file.dispose();
      }
    });

    // Each tag had a limit of its own: such a file of 1 MB took 3 GB to open, and an
    // edit wrote the frames unpacked or failed.
    it(`[${backend}] the frames of all tags unpack within one limit`, async () => {
      const tl = await init();
      const size = 60 * 1024 * 1024;
      const packed = [1, 2, 3, 4, 5].map((fill) => {
        const content = new Uint8Array(size).fill(fill);
        content.set(enc.encode(`o${fill}\0`));
        const body = cat(syncsafe(size), deflateSync(content));
        return cat(
          enc.encode("PRIV"),
          syncsafe(body.length),
          Uint8Array.of(0, 0x09),
          body,
        );
      });
      const source = cat(
        id3v2([text("TIT2", "T")]),
        ...packed.map((frame) =>
          cat(
            enc.encode("ID3"),
            Uint8Array.of(4, 0, 0),
            syncsafe(frame.length),
            frame,
          ),
        ),
        await audioOf("mp3"),
      );
      const saved = Buffer.from(
        await edited(tl, source, (file) => file.setProperty("title", "New")),
      );
      expect([
        saved.length < source.length + 10_000,
        packed.map((frame) => saved.includes(Buffer.from(frame))),
      ]).toStrictEqual([true, packed.map(() => true)]);
    });

    it(`[${backend}] what the first tag unpacks to counts for the others`, async () => {
      const tl = await init();
      const plain = (n: number) =>
        Uint8Array.from([24, 16, 8, 0].map((shift) => (n >> shift) & 0xff));
      const tagOf = (
        version: 3 | 4,
        megabytes: number,
        hasExtended = false,
      ) => {
        const sizeOf = version === 3 ? plain : syncsafe;
        const size = megabytes * 1024 * 1024;
        const owner = enc.encode(`${megabytes}\0`);
        const content = cat(owner, new Uint8Array(size - owner.length));
        const packed = cat(sizeOf(size), deflateSync(content));
        const body = cat(
          hasExtended ? cat(plain(6), new Uint8Array(6)) : new Uint8Array(),
          enc.encode("PRIV"),
          sizeOf(packed.length),
          Uint8Array.of(0, version === 3 ? 0x80 : 0x09),
          packed,
        );
        return cat(
          enc.encode("ID3"),
          Uint8Array.of(version, 0, hasExtended ? 0x40 : 0),
          syncsafe(body.length),
          body,
        );
      };
      const unpacked = async (...tags: Uint8Array[]) => {
        const file = await tl.open(cat(...tags, await audioOf("mp3")));
        try {
          return file
            .getId3v2Frames("PRIV")
            .map(({ data }) => data.length / 1024 / 1024)
            .filter((megabytes) => megabytes >= 1);
        } finally {
          file.dispose();
        }
      };
      expect([
        await unpacked(tagOf(4, 40), tagOf(4, 10)),
        await unpacked(tagOf(4, 60), tagOf(4, 10)),
        // TagLib does not read a tag with this header whole, so it is read again.
        await unpacked(tagOf(3, 40, true), tagOf(4, 10)),
        await unpacked(tagOf(3, 60, true), tagOf(4, 10)),
      ]).toStrictEqual([[40, 10], [60], [40, 10], [60]]);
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

    it(`[${backend}] a later tag with an extended header is shown and folded`, async () => {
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
        // The later tag folds into the first (taglib-mfmy.85).
        expect(
          tagsOf(bytes).map((frames) =>
            frames.filter((f) => /TALB|TCOM/.test(f)).sort(),
          ),
        ).toStrictEqual([["TALB=New", "TCOM=Composer"]]);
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

/**
 * The fold (taglib-mfmy.85, owner rulings 2026-12-21): tags stacked at the start
 * are folded into the first at open. A save without an edit writes nothing; an
 * edited save that changes the ID3v2 content writes one tag holding every value
 * the file showed. Bytes the fold did not read stay behind it.
 */
describe("stacked ID3v2 tags fold into the first", () => {
  const chapter = (id: string, ...frames: Frame[]): Frame => [
    "CHAP",
    cat(
      enc.encode(`${id}\0`),
      ...[0, 1000, 0xffffffff, 0xffffffff].map((n) =>
        Uint8Array.from([24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff)),
      ),
      id3v2(frames).subarray(10),
    ),
  ];
  const third = id3v2([text("TALB", "Third"), text("TCOM", "Composer")]);
  const has = (bytes: Uint8Array, part: Uint8Array) =>
    Buffer.from(bytes).includes(Buffer.from(part));

  for (const backend of BACKENDS) {
    const init = () => TagLib.initialize({ forceWasmType: backend });

    for (const format of FORMATS) {
      it(`[${backend}] ${format}: an edited save writes one tag with every shown value`, async () => {
        const tl = await init();
        const audio = await audioOf(format);
        const bytes = await edited(
          tl,
          cat(id3v2(FIRST), id3v2(SECOND), third, audio),
          (file) => file.setProperty("artist", "New"),
        );
        expect({
          tags: tagsOf(bytes).map((frames) => [...frames].sort()),
          audio: has(bytes, audio.subarray(-4096, -200)),
        }).toStrictEqual({
          tags: [
            [
              "APIC=image/png|\u0003|\u00c2\u0089PNGfront",
              "PRIV=wner|\u0001\u0002data",
              "TALB=Album",
              "TCOM=Composer",
              "TCON=Jazz",
              "TIT2=First",
              "TPE1=New",
              "TXXX=Custom|Value",
            ],
          ],
          audio: true,
        });
      });

      it(`[${backend}] ${format}: a save without an edit keeps every byte`, async () => {
        const tl = await init();
        const source = cat(
          id3v2(FIRST),
          id3v2(SECOND, 64),
          third,
          await audioOf(format),
        );
        const file = await tl.open(source.slice());
        try {
          file.save();
          expect(Buffer.compare(file.getFileBuffer(), source)).toBe(0);
        } finally {
          file.dispose();
        }
      });
    }

    it(`[${backend}] TagLib's own sample keeps every value in one tag`, async () => {
      const tl = await init();
      const source = new Uint8Array(
        await readFile("lib/taglib/tests/data/duplicate_id3v2.mp3"),
      );
      const reads = async (bytes: Uint8Array) => {
        const file = await tl.open(bytes);
        const p = { ...file.properties(), artist: undefined };
        const pictures = file.getPictures().length;
        file.dispose();
        return { p, pictures };
      };
      const before = await reads(source);
      const bytes = await edited(tl, source, (f) =>
        f.setProperty("artist", "New"),
      );
      expect({
        tags: tagsOf(bytes).length,
        ...(await reads(bytes)),
      }).toStrictEqual({
        tags: 1,
        ...before,
      });
    });

    it(`[${backend}] a number in one tag and its total in another keep both`, async () => {
      const tl = await init();
      const source = cat(
        id3v2([text("TIT2", "T"), text("TRCK", "3")]),
        id3v2([text("TRCK", "3/12")]),
        await audioOf("mp3"),
      );
      const bytes = await edited(tl, source, (f) =>
        f.setProperty("artist", "New"),
      );
      const file = await tl.open(bytes);
      const read = [file.tag().track, file.properties().trackNumber];
      file.dispose();
      expect({ tags: tagsOf(bytes), read }).toStrictEqual({
        tags: [["TIT2=T", "TRCK=3/12", "TPE1=New"]],
        read: [3, ["3/12"]],
      });
    });

    it(`[${backend}] a FLAC edit of its own comment keeps the ID3v2 tags' bytes`, async () => {
      const tl = await init();
      const region = cat(id3v2(FIRST), id3v2(SECOND, 64), third);
      const bytes = await edited(tl, cat(region, await audioOf("flac")), (f) =>
        f.setProperty("conductor", "C"),
      );
      expect(Buffer.compare(bytes.subarray(0, region.length), region)).toBe(0);
      const file = await tl.open(bytes);
      expect(file.getProperty("conductor")).toStrictEqual(["C"]);
      file.dispose();
    });

    it(`[${backend}] bytes of a damaged later tag the fold did not read stay, and the audio`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      const later = [
        text("TIT2", "Second"),
        text("TALB", "Album"),
        text("TCON", "Jazz"),
      ];
      const intoAudio = id3v2(later);
      intoAudio.set(syncsafe(readSyncsafe(intoAudio, 6) + 3000), 6);
      const cut = id3v2([...later, text("TCOM", "Composer cut")]);
      const tcom = Buffer.from(cut).indexOf("TCOM");
      cut.set(syncsafe(500), tcom + 4);
      const junk = Uint8Array.from({ length: 64 }, (_, i) => i + 1);
      const limit = Array.from({ length: 16 }, (_, i) =>
        id3v2([text("TXXX", `N\0${i}`)]),
      );
      const beyond = id3v2([text("TCOM", "Composer beyond")]);
      const cases = {
        intoAudio: { tags: [intoAudio], kept: audio, album: ["Album"] },
        cut: {
          tags: [cut],
          kept: cat(cut.subarray(tcom), audio),
          album: ["Album"],
        },
        junk: {
          tags: [junk, id3v2(later)],
          kept: cat(junk, id3v2(later), audio),
          album: undefined,
        },
        limit: {
          tags: [...limit, beyond],
          kept: cat(beyond, audio),
          album: undefined,
        },
      };
      for (const [name, { tags, kept, album }] of Object.entries(cases)) {
        const bytes = await edited(tl, cat(id3v2(FIRST), ...tags, audio), (f) =>
          f.setProperty("artist", "New"),
        );
        const tagSize = 10 + readSyncsafe(bytes, 6);
        const file = await tl.open(bytes);
        const read = [
          file.getProperty("album")?.[0],
          file.getProperty("artist"),
        ];
        file.dispose();
        expect(
          {
            kept: Buffer.compare(bytes.subarray(tagSize), kept),
            read,
          },
          name,
        ).toStrictEqual({ kept: 0, read: [album?.[0], ["New"]] });
      }
    });

    it(`[${backend}] a frame with an invalid ID in a later tag hides none behind it`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      const later = id3v2([
        text("TIT2", "Second"),
        text("TCP ", "1"),
        text("TS2\0", "Sort"),
        text("TALB", "Album"),
        text("TCON", "Jazz"),
      ]);
      const bytes = await edited(tl, cat(id3v2(FIRST), later, audio), (f) =>
        f.setProperty("artist", "New"),
      );
      const file = await tl.open(bytes);
      const read = file.properties();
      file.dispose();
      // Whatever stands between the tag and the audio, players take for sound.
      const behind = bytes.subarray(10 + readSyncsafe(bytes, 6));
      expect({ read, audio: Buffer.compare(behind, audio) }).toStrictEqual({
        read: {
          title: ["First"],
          artist: ["New"],
          album: ["Album"],
          genre: ["Jazz"],
        },
        audio: 0,
      });
    });

    it(`[${backend}] a frame with an invalid ID goes with the last field of its tag`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      const source = id3v2([text("TIT2", "T"), text("Txyz", "Secret")], 20);
      const cleared = await clearTags(cat(source, audio));
      expect(Buffer.from(cleared).includes("Secret")).toStrictEqual(false);
      const emptied = await edited(tl, cat(source, audio), (f) =>
        f.setProperties({ title: [] }),
      );
      expect(Buffer.from(emptied).includes("Secret")).toStrictEqual(false);
    });

    it(`[${backend}] frames with an invalid ID do not make a merged tag damaged`, async () => {
      const tl = await init();
      // TagLib cannot write it anew, so a save that has to is refused.
      const secret: Frame = ["TCOP", enc.encode("\u0080cipher"), 0x04];
      const zeroEnded: Frame = [
        "Txyz",
        cat(enc.encode("\0V"), new Uint8Array(9)),
      ];
      const bytes = await edited(
        tl,
        cat(
          id3v2([text("TIT2", "First"), secret]),
          id3v2([text("Tabc", ""), zeroEnded, text("TALB", "Album")]),
          await audioOf("mp3"),
        ),
        (f) => f.setProperty("artist", "New"),
      );
      const own = Buffer.from(bytes.subarray(0, 10 + readSyncsafe(bytes, 6)));
      const kept = [secret, zeroEnded, text("TALB", "Album")].map((each) =>
        own.includes(Buffer.from(id3v2([each]).subarray(10))),
      );
      expect(kept).toStrictEqual([true, true, true]);
    });

    it(`[${backend}] an unreadable later frame keeps its bytes, or refuses a rewrite`, async () => {
      const tl = await init();
      const secret = (flags: number): Frame => [
        "TCOM",
        enc.encode("\u0003secret"),
        flags,
      ];
      const same = id3v2([text("TALB", "Album"), secret(0x04)]);
      const frame = same.subarray(
        10 + Buffer.from(same.subarray(10)).indexOf("TCOM"),
      );
      const saved = await edited(
        tl,
        cat(id3v2(FIRST), same, await audioOf("mp3")),
        (f) => f.setProperty("artist", "New"),
      );
      expect([tagsOf(saved).length, has(saved, frame)]).toStrictEqual([
        1,
        true,
      ]);

      const older = id3v2([text("TALB", "Album"), secret(0x40)], 0, 3);
      for (const format of ["mp3", "flac"] as const) {
        const source = cat(id3v2(FIRST), older, await audioOf(format));
        const file = await tl.open(source.slice());
        try {
          file.setProperty("artist", "New");
          expect(() => file.save(), format).toThrow(/TCOM.*removeId3v2Frames/);
          expect(Buffer.compare(file.getFileBuffer(), source), format).toBe(0);
        } finally {
          file.dispose();
        }
      }
      const region = cat(id3v2(FIRST), older);
      const flac = await edited(tl, cat(region, await audioOf("flac")), (f) =>
        f.setProperty("conductor", "C"),
      );
      expect(Buffer.compare(flac.subarray(0, region.length), region)).toBe(0);
    });

    it(`[${backend}] copies of one chapter merge inside it, the first copy winning`, async () => {
      const tl = await init();
      const source = cat(
        id3v2([text("TIT2", "T"), chapter("c1", text("TIT2", "One"))]),
        id3v2([
          chapter(
            "c1",
            text("TIT2", "Old"),
            text("TIT3", "only here"),
            cover(3, "late"),
          ),
          chapter("c9", text("TIT2", "Other")),
        ]),
        await audioOf("mp3"),
      );
      const bytes = await edited(tl, source, (f) =>
        f.setProperty("artist", "New"),
      );
      const chapters = tagsOf(bytes).map((frames) =>
        frames
          .filter((f) => f.startsWith("CHAP"))
          .map((f) =>
            ["One", "Old", "only here", "PNGlate", "Other"].filter((t) =>
              f.includes(t),
            ),
          ),
      );
      expect(chapters).toStrictEqual([[["One", "only here", "PNGlate"]]]);
    });

    it(`[${backend}] a number and its total are read as the tag that holds them first`, async () => {
      const tl = await init();
      const about = async (...tags: Frame[][]) => {
        const source = cat(
          ...tags.map((frames) => id3v2(frames)),
          await audioOf("mp3"),
        );
        const bytes = await edited(tl, source, (f) =>
          f.setProperty("artist", "New"),
        );
        const file = await tl.open(bytes);
        const p = file.properties();
        file.dispose();
        return [
          tagsOf(bytes).length,
          p.discNumber,
          p.totalDiscs,
          p.trackNumber,
          p.totalTracks,
        ];
      };
      expect({
        // A later tag that holds the pair alone: its frames, as they are.
        alone: await about(
          [text("TIT2", "T")],
          [text("TRCK", "3/12"), text("TXXX", "TOTALTRACKS\u0000abc")],
        ),
        // The total of a later tag's other number is not shown (taglib-mfmy.49.9).
        another: await about(
          [text("TPOS", "1")],
          [text("TPOS", "2/3"), text("TXXX", "DISCTOTAL\u00003")],
        ),
      }).toStrictEqual({
        alone: [1, undefined, undefined, ["3/12"], ["abc"]],
        another: [1, ["1"], undefined, undefined, undefined],
      });
    });

    it(`[${backend}] a later total of 0, which holds nothing, opens and goes`, async () => {
      const tl = await init();
      const zero = text("TXXX", "DISCTOTAL\u00000");
      const source = cat(
        id3v2([text("TPE2", "")]),
        id3v2([zero]),
        await audioOf("mp3"),
      );
      const bytes = await edited(tl, source, (f) =>
        f.setProperty("artist", "New"),
      );
      // A total of 0 is not set: like an empty value, it goes when the tags fold.
      expect(tagsOf(bytes)).toStrictEqual([["TPE2=", "TPE1=New"]]);
    });

    it(`[${backend}] a later tag that flags a footer it lacks keeps the audio behind it`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      const later = id3v2([text("TALB", "Album")]);
      later[5] = 0x10;
      const bytes = await edited(tl, cat(id3v2(FIRST), later, audio), (f) =>
        f.setProperty("artist", "New"),
      );
      const end = 10 + readSyncsafe(bytes, 6);
      expect(Buffer.compare(bytes.subarray(end), audio)).toBe(0);
    });

    it(`[${backend}] fields that cannot be decoded stay beside each other`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      // UTF-16 without its mark, which no program can be sure of.
      const field = (id: string, name: string, value: string): Frame => [
        id,
        cat(
          Uint8Array.of(1),
          enc.encode(id === "TXXX" ? "" : "eng"),
          Uint8Array.of(0xff, 0xfe),
          Buffer.from(`${name}\0${value}`, "utf16le"),
        ),
      ];
      for (const id of ["COMM", "USLT", "TXXX"]) {
        const source = cat(
          id3v2([field(id, "Foo", "one")]),
          id3v2([field(id, "Bar", "two")]),
          audio,
        );
        const bytes = Buffer.from(
          await edited(tl, source, (f) => f.setProperty("title", "New")),
        );
        expect(
          ["one", "two"].map((value) =>
            bytes.includes(Buffer.from(value, "utf16le")),
          ),
          id,
        ).toStrictEqual([true, true]);
      }
    });

    it(`[${backend}] a later tag that takes in audio leaves none of its padding in front of it`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      for (const over of [1, 10, 1000]) {
        const later = id3v2([text("TALB", "Album")], 50);
        later.set(syncsafe(later.length - 10 + over), 6);
        const bytes = await edited(tl, cat(id3v2(FIRST), later, audio), (f) =>
          f.setProperty("artist", "New"),
        );
        const end = 10 + readSyncsafe(bytes, 6);
        expect(Buffer.compare(bytes.subarray(end), audio), `${over}`).toBe(0);
      }
    });

    // TagLib counts a footer wherever the header flags one, in any version, and a
    // save took 10 bytes behind a tag without one along (taglib-mfmy.90).
    const footless = (tag: Uint8Array) => {
      const out = tag.slice();
      out[5] |= 0x10;
      return out;
    };
    /**
     * Whether `audio` starts at `at` in `bytes` and is whole. A FLAC save writes the
     * blocks behind its marker anew; the fixture's audio is far more than half of it.
     */
    const follows = (audio: Uint8Array, bytes: Uint8Array, at: number) => {
      const start = Buffer.compare(
        bytes.subarray(at, at + 4),
        audio.subarray(0, 4),
      );
      const half = Math.ceil(audio.length / 2);
      return (
        start === 0 &&
        Buffer.compare(bytes.subarray(-half), audio.subarray(-half)) === 0
      );
    };
    for (const format of FORMATS) {
      it(`[${backend}] ${format}: one tag that flags a footer it lacks takes no audio along`, async () => {
        const tl = await init();
        const audio = await audioOf(format);
        for (const version of [3, 4] as const) {
          const source = cat(footless(id3v2(FIRST, 20, version)), audio);
          const behind = async (edit: (file: AudioFile) => void) => {
            const bytes = await edited(tl, source, edit);
            const tagged =
              Buffer.from(bytes.subarray(0, 3)).toString() === "ID3";
            const end = tagged ? 10 + readSyncsafe(bytes, 6) : 0;
            return follows(audio, bytes, end);
          };
          expect(
            [
              await behind((f) =>
                f.setId3v2Frames("TCOM", [enc.encode("\u0003New")]),
              ),
              await behind((f) => {
                for (const id of ["TIT2", "TPE1"]) f.removeId3v2Frames(id);
              }),
              Buffer.compare(await edited(tl, source), source),
            ],
            `ID3v2.${version}`,
          ).toStrictEqual([true, true, 0]);
        }
      });

      it(`[${backend}] ${format}: a tag right behind one that lacks its flagged footer is folded`, async () => {
        const tl = await init();
        const audio = await audioOf(format);
        const later = id3v2([text("TCOM", "Composer")], 30);
        const last = id3v2([text("TCON", "Jazz")]);
        for (const tags of [
          [footless(id3v2(FIRST)), later],
          [footless(id3v2(FIRST)), footless(later), last],
          [id3v2(FIRST), footless(later), last],
          [id3v2(FIRST), later, footless(last)],
        ]) {
          const source = cat(...tags, audio);
          const bytes = await edited(tl, source, (f) =>
            f.setId3v2Frames("TPE1", [enc.encode("\u0003New")]),
          );
          const end = 10 + readSyncsafe(bytes, 6);
          expect({
            ids: tagsOf(bytes).map((frames) =>
              frames.map((f) => f.slice(0, 4)).sort(),
            ),
            audio: follows(audio, bytes, end),
            untouched: Buffer.compare(await edited(tl, source), source),
          }).toStrictEqual({
            ids: [
              [
                "TCOM",
                "TIT2",
                "TPE1",
                ...(tags.includes(last) || tags.length === 3 ? ["TCON"] : []),
              ].sort(),
            ],
            audio: true,
            untouched: 0,
          });
        }
      });
    }

    // What stands where the header flags a footer decides whether it is one. A save
    // that took a damaged one for audio left it between the tag and a TrueAudio
    // file's audio, and no program could play the file.
    for (const format of FORMATS) {
      it(`[${backend}] ${format}: a save leaves the audio playable, whatever stands for the flagged footer`, async () => {
        const tl = await init();
        const audio = await audioOf(format);
        const about = async (bytes: Uint8Array) => {
          const file = await tl.open(bytes.slice());
          const { duration, sampleRate, bitrate } =
            file.audioProperties() ?? {};
          const seen = {
            format: file.getFormat(),
            duration,
            sampleRate,
            bitrate,
            title: file.getProperty("title"),
          };
          file.dispose();
          return seen;
        };
        const tag = footless(id3v2([text("TPE1", "Artist")], 40));
        const later = id3v2([text("TCOM", "Composer")], 30);
        const plain = await about(
          cat(id3v2([text("TPE1", "Artist")], 40), audio),
        );
        const empty = footless(id3v2([]));
        const passedOver = footless(
          id3v2([["TCO", enc.encode("\0Jazz")]], 0, 2),
        );
        passedOver[5] |= 0x40;
        const fronts: Record<string, Uint8Array[]> = {
          missing: [tag],
          whole: [tag, enc.encode("3DI"), tag.subarray(3, 10)],
          zeros: [tag, new Uint8Array(10)],
          lowercase: [tag, enc.encode("3di"), tag.subarray(3, 10)],
          "a copy of the header": [tag, tag.subarray(0, 10)],
          other: [tag, enc.encode("BADFOOTER!")],
          "like an MPEG frame": [
            tag,
            Uint8Array.of(0xff, 0xe3, 1, 2, 3, 4, 5, 6, 7, 8),
          ],
          "like an MPEG frame of a known length": [
            tag,
            Uint8Array.of(0xff, 0xfb, 0x90, 0x64, 3, 4, 5, 6, 7, 8),
          ],
          "missing before a tag": [tag, later],
          "missing in an empty tag": [empty],
          "missing in an empty tag before a tag": [empty, later],
          "missing in a later tag": [id3v2(FIRST), footless(later)],
          "missing in a later tag that is passed over": [
            id3v2([text("TPE1", "Artist")]),
            passedOver,
            later,
          ],
        };
        for (const [name, parts] of Object.entries(fronts)) {
          const front = cat(...parts);
          const source = cat(front, audio);
          const end = front.length;
          const results = [];
          for (const edit of [
            (f: AudioFile) =>
              f.setId3v2Frames("TENC", [enc.encode("\u0003New")]),
            (f: AudioFile) => {
              for (const { id } of f.getId3v2Frames()) f.removeId3v2Frames(id);
            },
          ]) {
            const bytes = await edited(tl, source, edit);
            results.push({
              ...(await about(bytes)),
              title: undefined,
              audio: follows(audio, bytes, id3v2End(bytes) ?? 0),
            });
          }
          const { title: _, ...opened } = await about(source);
          expect(
            {
              // What decides how much of a file is loaded, and what its audio is.
              end: id3v2End(source),
              opened,
              results,
              untouched: Buffer.compare(await edited(tl, source), source),
            },
            name,
          ).toStrictEqual({
            end,
            opened: (({ title: _title, ...rest }) => rest)(plain),
            results: [1, 2].map(() => ({
              ...plain,
              title: undefined,
              audio: true,
            })),
            untouched: 0,
          });
        }
      });
    }

    it(`[${backend}] a save keeps bytes of an unknown kind behind a tag that lacks its flagged footer`, async () => {
      const tl = await init();
      // As in AC-3 and DTS, no mark that TagLib knows.
      const audio = Uint8Array.from({ length: 5000 }, (_, i) =>
        i === 0 ? 0x0b : i === 1 ? 0x77 : (i * 7) % 251,
      );
      // The header of an MPEG frame, and none where that frame would end.
      const likeMpeg = audio.slice();
      likeMpeg.set([0xff, 0xfb, 0x90, 0x64], 10);
      for (const unknown of [audio, likeMpeg]) {
        const source = cat(footless(id3v2(FIRST, 20)), unknown);
        const bytes = await edited(tl, source, (f) =>
          f.setId3v2Frames("TCOM", [enc.encode("\u0003New")]),
        );
        const end = 10 + readSyncsafe(bytes, 6);
        expect({
          kept: Buffer.compare(bytes.subarray(end), unknown),
          end: id3v2End(source),
        }).toStrictEqual({ kept: 0, end: source.length - unknown.length });
      }
    });

    it(`[${backend}] the footer of a damaged later tag goes with its header`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      const later = footless(id3v2([text("TALB", "Album")], 40));
      later.set(enc.encode("junk!"), later.length - 20);
      const left = later.subarray(later.length - 40);
      const footers = {
        whole: cat(enc.encode("3DI"), later.subarray(3, 10)),
        // Left behind, it would read as a tag that takes in the audio.
        copy: later.subarray(0, 10),
      };
      for (const [name, footer] of Object.entries(footers)) {
        const behind = [];
        let bytes = cat(id3v2(FIRST), later, footer, audio);
        for (const edit of [
          (f: AudioFile) => {
            for (const { id } of f.getId3v2Frames()) f.removeId3v2Frames(id);
          },
          (f: AudioFile) => f.setProperty("composer", "One"),
          (f: AudioFile) => f.setProperty("composer", "Two"),
        ]) {
          bytes = new Uint8Array(await edited(tl, bytes, edit));
          behind.push(
            Buffer.compare(
              bytes.subarray(id3v2End(bytes) ?? 0),
              cat(left, audio),
            ),
          );
        }
        expect(behind, name).toStrictEqual([0, 0, 0]);
      }
    });

    it(`[${backend}] a FLAC file shows its own title behind a tag that lacks its footer`, async () => {
      const tl = await init();
      const source = cat(footless(id3v2(FIRST)), await audioOf("flac"));
      const file = await tl.open(source);
      expect([file.getFormat(), file.getProperty("title")]).toStrictEqual([
        "FLAC",
        ["Kiss"],
      ]);
      file.dispose();
    });

    it(`[${backend}] an ID3v1 tag right behind one that lacks its footer is replaced whole`, async () => {
      const tl = await init();
      const v1 = new Uint8Array(128);
      v1.set(enc.encode("TAGOldTitle"));
      const source = cat(footless(id3v2(FIRST, 40)), v1);
      const bytes = await edited(tl, source, (f) =>
        f.setProperty("title", "NewTitle"),
      );
      expect(Buffer.from(bytes.subarray(-128, -114)).toString("latin1")).toBe(
        "TAGNewTitle\0\0\0",
      );
    });

    it(`[${backend}] a FLAC file loses no byte when tags that lack a flagged footer go`, async () => {
      const tl = await init();
      const audio = await audioOf("flac");
      const later = id3v2([text("TCOM", "Composer")], 30);
      const bytes = await edited(
        tl,
        cat(footless(id3v2(FIRST)), later, audio),
        (f) => f.stripId3Tags({ v2: true }),
      );
      expect(Buffer.from(bytes.subarray(0, 4)).toString()).toBe("fLaC");
    });

    it(`[${backend}] removing ID3v1 refuses to write a frame only TagLib's render could`, async () => {
      const tl = await init();
      const v1 = new Uint8Array(128);
      v1.set(enc.encode("TAG"));
      v1.set(enc.encode("1999"), 93);
      v1[127] = 255;
      // A grouped frame of a later ID3v2.3 tag cannot be written in ID3v2.4.
      const grouped: Frame = [
        "TCOM",
        cat(Uint8Array.of(7), enc.encode("\0secret")),
        0x20,
      ];
      const source = cat(
        id3v2(FIRST),
        id3v2([text("TALB", "Album"), grouped], 0, 3),
        await audioOf("mp3"),
        v1,
      );
      const file = await tl.open(source.slice());
      try {
        expect(() => file.save({ id3v1: "remove" })).toThrow(
          /TCOM.*removeId3v2Frames/,
        );
        expect(Buffer.compare(file.getFileBuffer(), source)).toBe(0);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] chapters and tables of contents fold by kind and ID`, async () => {
      const tl = await init();
      const be32 = (n: number) =>
        Uint8Array.from([24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff));
      const chap = (id: string, start: number, ...frames: Frame[]): Frame => [
        "CHAP",
        cat(
          enc.encode(`${id}\0`),
          ...[start, start + 1000, 0xffffffff, 0xffffffff].map(be32),
          id3v2(frames).subarray(10),
        ),
      ];
      const toc = (
        id: string,
        entries: string[],
        ...frames: Frame[]
      ): Frame => [
        "CTOC",
        cat(
          enc.encode(`${id}\0`),
          Uint8Array.of(3, entries.length),
          ...entries.map((entry) => enc.encode(`${entry}\0`)),
          id3v2(frames).subarray(10),
        ),
      ];
      const about = async (...tags: Frame[][]) => {
        const source = cat(
          ...tags.map((frames) => id3v2(frames)),
          await audioOf("mp3"),
        );
        const bytes = await edited(tl, source, (f) =>
          f.setProperty("artist", "New"),
        );
        const file = await tl.open(bytes);
        const chapters = file.getChapters().map((c) => [c.id, c.title]);
        const tables = file.getId3v2Frames("CTOC").map((f) =>
          Buffer.from(f.data)
            .toString("latin1")
            .replace(/[^\x20-\x7e]+/g, " "),
        );
        file.dispose();
        return { tags: tagsOf(bytes).length, chapters, tables };
      };
      expect({
        // A table of contents is no copy of a chapter of its ID.
        kinds: await about(
          [text("TIT2", "T"), toc("ch1", [])],
          [toc("toc", ["ch1"]), chap("ch1", 0, text("TIT2", "Intro"))],
        ),
        // The tag with chapters states their table; the first tag's, without
        // chapters, gives it only what it lacks (ADR-012).
        table: await about(
          [text("TIT2", "T"), toc("toc", ["gone"], text("TIT3", "Sub"))],
          [
            toc("toc", ["c1", "c2"], text("TIT2", "Contents")),
            chap("c1", 0, text("TIT2", "One")),
            chap("c2", 1000, text("TIT2", "Two")),
          ],
        ),
      }).toStrictEqual({
        kinds: {
          tags: 1,
          chapters: [["ch1", "Intro"]],
          tables: ["ch1 ", "toc ch1 "],
        },
        table: {
          tags: 1,
          chapters: [
            ["c1", "One"],
            ["c2", "Two"],
          ],
          tables: ["toc c1 c2 TIT2 ContentsTIT3 Sub"],
        },
      });
    });

    it(`[${backend}] frames of one ID that name themselves apart are kept apart`, async () => {
      const tl = await init();
      const rva2 = (ident: string, adjust: number): Frame => [
        "RVA2",
        cat(
          enc.encode(`${ident}\0`),
          Uint8Array.of(1, (adjust >> 8) & 0xff, adjust & 0xff, 0),
        ),
      ];
      const source = cat(
        id3v2([text("TIT2", "T"), rva2("track", 0x0200)]),
        id3v2([rva2("album", 0x0100), rva2("track", 0x0300)]),
        await audioOf("mp3"),
      );
      const bytes = await edited(tl, source, (f) =>
        f.setProperty("artist", "New"),
      );
      // The later "track" adjustment is older than the first's, and goes.
      expect(
        tagsOf(bytes).map((frames) =>
          frames
            .filter((f) => f.startsWith("RVA2"))
            .map((f) => f.slice(5, f.indexOf("|"))),
        ),
      ).toStrictEqual([["rack", "lbum"]]);
    });

    it(`[${backend}] a protected frame in a later copy of a chapter keeps its bytes`, async () => {
      const tl = await init();
      const be32 = (n: number) =>
        Uint8Array.from([24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff));
      const chap = (end: number, ...frames: Frame[]): Frame => [
        "CHAP",
        cat(
          enc.encode("c1\0"),
          ...[0, end, 0xffffffff, 0xffffffff].map(be32),
          id3v2(frames).subarray(10),
        ),
      ];
      const secret: Frame = ["TIT3", enc.encode("\u0003secret"), 0x04];
      const locked = id3v2([secret]).subarray(10);
      // The later copy states other times: the first copy's win.
      const bytes = await edited(
        tl,
        cat(
          id3v2([text("TIT2", "T"), chap(1000, text("TIT2", "One"))]),
          id3v2([chap(2000, text("TIT2", "Old"), secret)]),
          await audioOf("mp3"),
        ),
        (f) => f.setProperty("artist", "New"),
      );
      expect([tagsOf(bytes).length, has(bytes, locked)]).toStrictEqual([
        1,
        true,
      ]);
    });

    it(`[${backend}] header flags that state nothing do not hide a later tag`, async () => {
      const tl = await init();
      // A flag no version defines, and an extended header that is not there:
      // TagLib reads such a tag from its first frame.
      const undefinedFlag = id3v2([text("TALB", "Album")], 0, 4);
      undefinedFlag[5] = 0x01;
      const noExtended = id3v2([text("TCOM", "Composer")]);
      noExtended[5] = 0x40;
      const file = await tl.open(
        cat(id3v2(FIRST), undefinedFlag, noExtended, await audioOf("mp3")),
      );
      const read = [file.getProperty("album"), file.getProperty("composer")];
      file.dispose();
      expect(read).toStrictEqual([["Album"], ["Composer"]]);
    });

    it(`[${backend}] a later tag the fold cannot read leaves those behind it readable`, async () => {
      const tl = await init();
      // An ID3v2.2 tag that states it is compressed: no program can read one.
      const odd = id3v2([latin1("TCO", "Jazz")], 0, 2);
      odd[5] = 0x40;
      const file = await tl.open(
        cat(
          id3v2(FIRST),
          odd,
          id3v2([text("TCOM", "Composer")]),
          await audioOf("mp3"),
        ),
      );
      const read = [file.getProperty("genre"), file.getProperty("composer")];
      file.dispose();
      expect(read).toStrictEqual([undefined, ["Composer"]]);
    });

    it(`[${backend}] a frame too short for the length it states hides no later frame`, async () => {
      const tl = await init();
      const short: Frame = ["XXXX", enc.encode("ab"), 0x01];
      const bytes = await edited(
        tl,
        cat(
          id3v2(FIRST),
          id3v2([text("TALB", "Album"), short, text("TCOM", "Composer")]),
          await audioOf("mp3"),
        ),
        (f) => f.setProperty("artist", "New"),
      );
      expect(
        tagsOf(bytes).map((frames) => frames.map((f) => f.slice(0, 4)).sort()),
      ).toStrictEqual([["TALB", "TCOM", "TIT2", "TPE1", "XXXX"]]);
    });

    it(`[${backend}] frames of one ID that cannot be read are kept apart by their content`, async () => {
      // Too short for the length it states, or compressed and damaged: TagLib
      // gives both no content, so copies counted as one (taglib-mfmy.92).
      const tl = await init();
      const forms: Record<string, (mark: string) => Frame> = {
        short: (mark) => ["XXXX", enc.encode(mark), 0x01],
        damaged: (mark) => [
          "XXXX",
          enc.encode(`\0\0\0\u0009no zlib ${mark}`),
          0x09,
        ],
      };
      for (const [name, form] of Object.entries(forms)) {
        const source = cat(
          id3v2([...FIRST, form("ab")]),
          id3v2([text("TALB", "Album"), form("cd")]),
          await audioOf("mp3"),
        );
        const file = await tl.open(source.slice());
        const listed = file
          .getId3v2Frames("XXXX")
          .map((f) => Buffer.from(f.data).toString("latin1").slice(-2));
        file.dispose();
        const bytes = await edited(tl, source, (f) =>
          f.setProperty("artist", "New"),
        );
        const kept = ["ab", "cd"].map((mark) =>
          has(bytes, id3v2([form(mark)]).subarray(10)),
        );
        expect(
          { listed, kept, tags: tagsOf(bytes).length },
          name,
        ).toStrictEqual({ listed: ["ab", "cd"], kept: [true, true], tags: 1 });
      }
    });

    it(`[${backend}] a later tag of which no frame can be read stays whole`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      // An extended header whose size cannot fit (taglib-mfmy.95).
      const body = cat(
        syncsafe(0x0fffffff),
        Uint8Array.of(1, 0),
        id3v2([text("TALB", "Album2")]).subarray(10),
      );
      const later = cat(
        enc.encode("ID3"),
        Uint8Array.of(4, 0, 0x40),
        syncsafe(body.length),
        body,
      );
      const bytes = await edited(tl, cat(id3v2(FIRST), later, audio), (f) =>
        f.setProperty("artist", "New"),
      );
      expect(has(bytes, cat(later, audio))).toBe(true);
    });

    it(`[${backend}] a frame a later tag held is listed as the first tag's are`, async () => {
      // ID3v2.3 text is listed as UTF-16, ID3v2.4 text as UTF-8 (taglib-mfmy.95).
      const tl = await init();
      const file = await tl.open(
        cat(
          id3v2([text("TIT2", "First")]),
          id3v2(
            [text("TALB", "\u00c4lbum"), chapter("c", text("TIT2", "\u00c4"))],
            0,
            3,
          ),
          await audioOf("mp3"),
        ),
      );
      const list = () =>
        file
          .getId3v2Frames()
          .filter((f) => f.id !== "TPE1")
          .map((f) => `${f.id}:${Buffer.from(f.data).toString("hex")}`);
      try {
        const before = list();
        file.setProperty("artist", "New");
        file.save();
        expect(before).toStrictEqual(list());
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a later tag whose size TagLib reads as 0 keeps its bytes`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      const later = id3v2([text("TALB", "Album2"), text("TCOM", "Comp2")]);
      // A plain size with the top bit set is no syncsafe size.
      later.set(Uint8Array.of(0, 0, 0, 0x80 | (later.length - 10)), 6);
      const bytes = await edited(tl, cat(id3v2(FIRST), later, audio), (f) =>
        f.setProperty("artist", "New"),
      );
      expect(has(bytes, cat(later, audio))).toBe(true);
    });

    it(`[${backend}] an ID3v2.3 first tag lists its frames as it does alone`, async () => {
      const tl = await init();
      const audio = await audioOf("mp3");
      const first = id3v2(
        [
          ["TPE1", enc.encode("\u0003\u00c4rtist")],
          ["COMM", enc.encode("\u0003eng\u0000\u00c7omment")],
        ],
        0,
        3,
      );
      const listed = async (bytes: Uint8Array) => {
        const file = await tl.open(bytes);
        const frames = file
          .getId3v2Frames()
          .map((f) => `${f.id}:${Buffer.from(f.data).toString("hex")}`);
        file.dispose();
        return frames;
      };
      const alone = await listed(cat(first, audio));
      const stacked = (
        await listed(cat(first, id3v2([text("TALB", "Al")]), audio))
      ).filter((f) => !f.startsWith("TALB"));
      expect(stacked).toStrictEqual(alone);
    });

    it(`[${backend}] ID3v1 is filled from the frames that can be read`, async () => {
      const tl = await init();
      const grouped: Frame = [
        "TIT2",
        cat(Uint8Array.of(9), enc.encode("\u0003Hidden")),
        0x40,
      ];
      const bytes = await edited(
        tl,
        cat(
          id3v2([text("TPE1", "A")]),
          id3v2([grouped]),
          id3v2([text("TIT2", "Plain")]),
          await audioOf("mp3"),
        ),
        (f) => f.setProperty("artist", "New"),
        { id3v1: "write" },
      );
      expect(
        Buffer.from(bytes.subarray(-125, -95))
          .toString("latin1")
          .replaceAll("\0", ""),
      ).toBe("Plain");
    });

    it(`[${backend}] a genre number no genre has gives way to a later genre in ID3v1`, async () => {
      const tl = await init();
      const bytes = await edited(
        tl,
        cat(
          id3v2([text("TIT2", "T"), text("TCON", "200")]),
          id3v2([text("TCON", "Jazz")]),
          await audioOf("mp3"),
        ),
        (f) => f.setProperty("artist", "New"),
        { id3v1: "write" },
      );
      expect([tagsOf(bytes).length, bytes[bytes.length - 1]]).toStrictEqual([
        1, 8,
      ]);
    });
  }
});
