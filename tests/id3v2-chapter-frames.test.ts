/**
 * @fileoverview What an ID3v2 chapter holds besides its title and times:
 * pictures, links, subtitles, frames TagLib does not know. A save keeps them
 * (taglib-mfmy.35), and setChapters() keeps them for every chapter that stays
 * (taglib-mfmy.39). Expectations are read from the saved bytes.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import type { Chapter } from "../src/index.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const enc = new TextEncoder();
const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const syncsafe = (n: number) =>
  Uint8Array.from([21, 14, 7, 0].map((shift) => (n >> shift) & 0x7f));
const u32 = (n: number) =>
  Uint8Array.from([24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff));
const latin1 = (b: Uint8Array) => Buffer.from(b).toString("latin1");

type Version = 3 | 4;
const NO_OFFSET = 0xffffffff;

const frame = (version: Version, id: string, data: Uint8Array, format = 0) =>
  cat(
    enc.encode(id),
    version === 4 ? syncsafe(data.length) : u32(data.length),
    Uint8Array.of(0, format),
    data,
  );

/** A picture whose bytes unsynchronisation changes. */
const PICTURE = cat(
  enc.encode("\0image/png\0\u0003\0"),
  Uint8Array.of(0xff, 0, 0xff, 0xe1, 7),
);

/** What each test chapter holds besides its title. */
const extras = (mark: string): [string, Uint8Array][] => [
  ["TIT3", enc.encode(`\0sub ${mark}`)],
  ["XABC", enc.encode(`unknown ${mark}`)],
  ["WXXX", enc.encode(`\0d\0http://${mark}`)],
  ["APIC", PICTURE],
  ["TCON", enc.encode("\0(Live)")],
];

function chapter(
  version: Version,
  id: string,
  [start, end]: readonly [number, number],
  title: string,
  offsets: readonly [number, number] = [NO_OFFSET, NO_OFFSET],
): Uint8Array {
  const subs = [["TIT2", enc.encode(`\0${title}`)] as const, ...extras(id)];
  return cat(
    enc.encode(`${id}\0`),
    u32(start),
    u32(end),
    u32(offsets[0]),
    u32(offsets[1]),
    ...subs.map(([sub, data]) => frame(version, sub, data)),
  );
}

function contents(
  version: Version,
  id: string,
  flags: number,
  children: string[],
): Uint8Array {
  return cat(
    enc.encode(`${id}\0`),
    Uint8Array.of(flags, children.length),
    ...children.map((child) => enc.encode(`${child}\0`)),
    ...extras(id).map(([sub, data]) => frame(version, sub, data)),
  );
}

const TOP = 0x02 | 0x01;

function unsynchronise(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  data.forEach((byte, i) => {
    out.push(byte);
    const next = data[i + 1];
    if (byte === 0xff && (next === undefined || next === 0 || next >= 0xe0)) {
      out.push(0);
    }
  });
  return Uint8Array.from(out);
}

async function mp3With(
  version: Version,
  frames: [string, Uint8Array][],
  unsynchronised = false,
): Promise<Uint8Array> {
  const perFrame = unsynchronised && version === 4;
  const plain = cat(
    ...frames.map(([id, data]) =>
      frame(version, id, perFrame ? unsynchronise(data) : data),
    ),
  );
  const body = unsynchronised && version === 3 ? unsynchronise(plain) : plain;
  const audio = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  return cat(
    enc.encode("ID3"),
    Uint8Array.of(version, 0, unsynchronised ? 0x80 : 0),
    syncsafe(body.length),
    body,
    audio.subarray(-40_000),
  );
}

const readSyncsafe = (b: Uint8Array, at: number) =>
  (b[at] << 21) | (b[at + 1] << 14) | (b[at + 2] << 7) | b[at + 3];

/** The frames of an ID3v2.4 body as [ID, data], up to the padding. */
function framesOf(body: Uint8Array): [string, Uint8Array][] {
  const frames: [string, Uint8Array][] = [];
  let at = 0;
  while (at + 10 <= body.length && body[at] !== 0) {
    const size = readSyncsafe(body, at + 4);
    frames.push([
      latin1(body.subarray(at, at + 4)),
      body.subarray(at + 10, at + 10 + size),
    ]);
    at += 10 + size;
  }
  return frames;
}

interface SavedChapter {
  id: string;
  times: [number, number];
  offsets: [number, number];
  title: string | undefined;
  /** The other sub-frames, in order. */
  rest: [string, string][];
}

interface Saved {
  chapters: SavedChapter[];
  contents: { id: string; children: string[]; rest: [string, string][] }[];
}

function saved(bytes: Uint8Array): Saved {
  const result: Saved = { chapters: [], contents: [] };
  // A tag without frames is removed.
  if (latin1(bytes.subarray(0, 3)) !== "ID3") return result;
  expect(bytes[3]).toBe(4);
  const body = bytes.subarray(10, 10 + readSyncsafe(bytes, 6));
  for (const [frameId, data] of framesOf(body)) {
    if (frameId !== "CHAP" && frameId !== "CTOC") continue;
    const end = data.indexOf(0);
    const id = latin1(data.subarray(0, end));
    const texts = (subs: Uint8Array) =>
      framesOf(subs).map(([sub, d]): [string, string] => [sub, latin1(d)]);
    if (frameId === "CHAP") {
      const view = new DataView(data.buffer, data.byteOffset + end + 1);
      const subs = texts(data.subarray(end + 17));
      result.chapters.push({
        id,
        times: [view.getUint32(0), view.getUint32(4)],
        offsets: [view.getUint32(8), view.getUint32(12)],
        title: subs.find(([sub]) => sub === "TIT2")?.[1].slice(1),
        rest: subs.filter(([sub]) => sub !== "TIT2"),
      });
      continue;
    }
    const children: string[] = [];
    let at = end + 3;
    for (let i = 0; i < data[end + 2]; i++) {
      const stop = data.indexOf(0, at);
      children.push(latin1(data.subarray(at, stop)));
      at = stop + 1;
    }
    result.contents.push({ id, children, rest: texts(data.subarray(at)) });
  }
  return result;
}

const kept = (mark: string) =>
  extras(mark).map(([id, data]): [string, string] => [id, latin1(data)]);

async function edited(
  backend: (typeof BACKENDS)[number],
  source: Uint8Array,
  edit: (file: AudioFile) => void = () => {},
): Promise<Saved> {
  const tl = await TagLib.initialize({ forceWasmType: backend });
  const file = await tl.open(source.slice());
  try {
    edit(file);
    expect(file.save()).toBe(true);
    return saved(file.getFileBuffer());
  } finally {
    file.dispose();
  }
}

const twoChapters = (version: Version): [string, Uint8Array][] => [
  ["CHAP", chapter(version, "c1", [0, 1000], "One", [10, 20])],
  ["CHAP", chapter(version, "c2", [1000, 2000], "Two", [20, 30])],
  ["CTOC", contents(version, "toc", TOP, ["c1", "c2"])],
];

const ONE: SavedChapter = {
  id: "c1",
  times: [0, 1000],
  offsets: [10, 20],
  title: "One",
  rest: kept("c1"),
};
const TWO: SavedChapter = {
  id: "c2",
  times: [1000, 2000],
  offsets: [20, 30],
  title: "Two",
  rest: kept("c2"),
};
const toc = (...children: string[]) => [
  { id: "toc", children, rest: kept("toc") },
];

type Edit = (chapters: Chapter[]) => Chapter[];

/** setChapters() calls on the two chapters, and what the file then holds. */
const EDITS: Record<string, [Edit, Saved]> = {
  "writing back what was read changes nothing": [
    (all) => all,
    { chapters: [ONE, TWO], contents: toc("c1", "c2") },
  ],
  "a new title is all that changes": [
    ([one, two]) => [{ ...one, title: "Uno" }, two],
    { chapters: [{ ...ONE, title: "Uno" }, TWO], contents: toc("c1", "c2") },
  ],
  "a title can be removed": [
    ([{ title: _title, ...one }, two]) => [one, two],
    {
      chapters: [{ ...ONE, title: undefined }, TWO],
      contents: toc("c1", "c2"),
    },
  ],
  "a new time drops the byte offset that stated the old one": [
    ([one, two]) => [one, { ...two, endTimeMs: 2500 }],
    {
      chapters: [
        ONE,
        { ...TWO, times: [1000, 2500], offsets: [20, NO_OFFSET] },
      ],
      contents: toc("c1", "c2"),
    },
  ],
  "a new chapter joins the table of contents behind the one before it": [
    ([one, two]) => [
      one,
      { startTimeMs: 500, endTimeMs: 1000, title: "Half" },
      two,
    ],
    {
      chapters: [
        ONE,
        {
          id: "chap1",
          times: [500, 1000],
          offsets: [NO_OFFSET, NO_OFFSET],
          title: "Half",
          rest: [],
        },
        TWO,
      ],
      contents: toc("c1", "chap1", "c2"),
    },
  ],
  "a removed chapter leaves the table of contents": [
    ([, two]) => [two],
    { chapters: [TWO], contents: toc("c2") },
  ],
  "chapters without an ID are new ones": [
    () => [{ startTimeMs: 0, endTimeMs: 1000, title: "One" }],
    {
      chapters: [
        {
          id: "chap0",
          times: [0, 1000],
          offsets: [NO_OFFSET, NO_OFFSET],
          title: "One",
          rest: [],
        },
      ],
      contents: toc("chap0"),
    },
  ],
  "no chapters, no table of contents": [
    () => [],
    { chapters: [], contents: [] },
  ],
};

describe("the frames inside an ID3v2 chapter", () => {
  for (const backend of BACKENDS) {
    for (const version of [3, 4] as const) {
      for (const unsynchronised of [false, true]) {
        const form = `ID3v2.${version}${unsynchronised ? ", unsynchronised" : ""}`;
        it(`[${backend}] ${form}: a save keeps them all, in order`, async () => {
          const source = await mp3With(
            version,
            twoChapters(version),
            unsynchronised,
          );
          const expected = { chapters: [ONE, TWO], contents: toc("c1", "c2") };
          expect(await edited(backend, source)).toStrictEqual(expected);
          expect(
            await edited(backend, source, (f) => f.tag().setTitle("New")),
          ).toStrictEqual(expected);
        });
      }

      for (const [name, [edit, expected]] of Object.entries(EDITS)) {
        it(`[${backend}] ID3v2.${version} setChapters(): ${name}`, async () => {
          const source = await mp3With(version, twoChapters(version));
          expect(
            await edited(backend, source, (file) =>
              file.setChapters(edit(file.getChapters())),
            ),
          ).toStrictEqual(expected);
        });
      }
    }

    it(`[${backend}] setChapters() keeps nested tables of contents`, async () => {
      const source = await mp3With(4, [
        ...twoChapters(4).slice(0, 2),
        ["CTOC", contents(4, "top", TOP, ["p1", "p2"])],
        ["CTOC", contents(4, "p1", 1, ["c1"])],
        ["CTOC", contents(4, "p2", 1, ["c2"])],
      ]);
      const tables = async (edit: Edit) =>
        (
          await edited(backend, source, (file) =>
            file.setChapters(edit(file.getChapters())),
          )
        ).contents.map(({ id, children }) => [id, ...children]);
      expect([
        await tables((all) => all),
        await tables((all) => [
          ...all,
          { startTimeMs: 2000, endTimeMs: 3000, title: "Three" },
        ]),
        await tables(([one]) => [one]),
      ]).toStrictEqual([
        [
          ["top", "p1", "p2"],
          ["p1", "c1"],
          ["p2", "c2"],
        ],
        [
          ["top", "p1", "p2"],
          ["p1", "c1"],
          ["p2", "c2", "chap2"],
        ],
        [
          ["top", "p1"],
          ["p1", "c1"],
        ],
      ]);
    });

    it(`[${backend}] setChapters() gives a new chapter an ID no other has`, async () => {
      const source = await mp3With(4, [
        ["CHAP", chapter(4, "chap0", [0, 1000], "One")],
        ["CHAP", chapter(4, "chap1", [1000, 2000], "Two")],
      ]);
      const { chapters } = await edited(backend, source, (file) =>
        file.setChapters([
          file.getChapters()[1],
          { startTimeMs: 2000, endTimeMs: 3000, title: "Three" },
        ]),
      );
      expect(chapters.map(({ id, title }) => [id, title])).toStrictEqual([
        ["chap1", "Two"],
        ["chap2", "Three"],
      ]);
    });

    it(`[${backend}] chapters that share an ID keep their own frames`, async () => {
      const shared = (start: number, mark: string) =>
        cat(
          enc.encode("same\0"),
          ...[start, start + 1000, NO_OFFSET, NO_OFFSET].map(u32),
          frame(4, "WXXX", enc.encode(`\0d\0http://${mark}`)),
        );
      // Stored out of order: getChapters() and setChapters() sort by time.
      const source = await mp3With(4, [
        ["CHAP", shared(1000, "late")],
        ["CHAP", shared(0, "early")],
      ]);
      const { chapters } = await edited(backend, source, (file) =>
        file.setChapters(file.getChapters()),
      );
      expect(
        chapters.map(({ times, rest }) => [times[0], rest[0][1]]),
      ).toStrictEqual([
        [0, "\0d\0http://early"],
        [1000, "\0d\0http://late"],
      ]);
    });

    it(`[${backend}] a grouped frame inside a chapter refuses the save`, async () => {
      const grouped = cat(
        enc.encode("c1\0"),
        ...[0, 1000, NO_OFFSET, NO_OFFSET].map(u32),
        frame(4, "TIT3", enc.encode("\u0007\0text"), 0x40),
      );
      const source = await mp3With(4, [["CHAP", grouped]]);
      await expect(edited(backend, source)).rejects.toThrow(/TIT3/);
    });
  }
});
