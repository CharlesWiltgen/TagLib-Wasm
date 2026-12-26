/**
 * @fileoverview What an ID3v2 chapter holds besides its title and times:
 * pictures, links, subtitles, frames TagLib does not know. A save keeps them
 * (taglib-mfmy.35), and setChapters() keeps them for every chapter that stays
 * (taglib-mfmy.39). Expectations are read from the saved bytes.
 */

import { describe, expect, it } from "vite-plus/test";
import { cpuTime } from "./_assert-helpers.ts";
import { readFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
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

/** A chapter of one second without frames. */
const bare = (id: string, start: number) =>
  cat(
    enc.encode(`${id}\0`),
    ...[start, start + 1000, NO_OFFSET, NO_OFFSET].map(u32),
  );

/** A top-level table of contents without frames. */
const table = (id: string, children: string[]) =>
  cat(
    enc.encode(`${id}\0`),
    Uint8Array.of(TOP, children.length),
    ...children.map((child) => enc.encode(`${child}\0`)),
  );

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

const synchronise = (data: Uint8Array) =>
  data.filter((byte, i) => byte !== 0 || data[i - 1] !== 0xff);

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
    const data = body.subarray(at + 10, at + 10 + size);
    const unsynchronised = (body[at + 9] & 0x02) !== 0;
    frames.push([
      latin1(body.subarray(at, at + 4)),
      unsynchronised ? synchronise(data) : data,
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
  // Without an edit nothing would be written.
  edit: (file: AudioFile) => void = (file) =>
    file.setProperty("composer", "Edited"),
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
          if (version === 3) return;
          // An ID3v2.4 tag also keeps the form they are stored in.
          const tl = await TagLib.initialize({ forceWasmType: backend });
          const file = await tl.open(source);
          file.setProperty("composer", "Edited");
          file.save();
          const out = Buffer.from(file.getFileBuffer());
          file.dispose();
          const stored = twoChapters(version).map(([, data]) =>
            unsynchronised ? unsynchronise(data) : data,
          );
          expect(
            stored.map((data) => out.includes(Buffer.from(data))),
          ).toStrictEqual(stored.map(() => true));
        });
      }

      for (const [name, [edit, expected]] of Object.entries(EDITS)) {
        it(`[${backend}] ID3v2.${version} setChapters(): ${name}`, async () => {
          const source = await mp3With(version, twoChapters(version));
          expect(
            await edited(backend, source, (file) => {
              file.setChapters(edit(file.getChapters()));
              if (name.startsWith("writing back")) {
                file.setProperty("composer", "Edited");
              }
            }),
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
        file.setChapters(
          file.getChapters().map((c) => ({ ...c, title: "New" })),
        ),
      );
      expect(
        chapters.map(({ times, rest }) => [times[0], rest[0][1]]),
      ).toStrictEqual([
        [0, "\0d\0http://early"],
        [1000, "\0d\0http://late"],
      ]);
    });

    /** The IDs of the chapters and of the entries in the first table. */
    const listed = async (
      chapterIds: string[],
      entries: string[],
      edit: Edit,
    ): Promise<[string[], string[]]> => {
      const source = await mp3With(4, [
        ...chapterIds.map((id, i): [string, Uint8Array] => [
          "CHAP",
          bare(id, i * 1000),
        ]),
        ["CTOC", table("toc", entries)],
      ]);
      const result = await edited(backend, source, (file) =>
        file.setChapters(edit(file.getChapters())),
      );
      return [
        result.chapters.map(({ id }) => id),
        result.contents[0]?.children ?? [],
      ];
    };
    const ids = (count: number, name = "c") =>
      Array.from({ length: count }, (_, i) => `${name}${i}`);
    const fresh = (count: number): Chapter[] =>
      Array.from({ length: count }, (_, i) => ({
        startTimeMs: i * 1000,
        endTimeMs: i * 1000 + 1000,
      }));

    it(`[${backend}] the table of contents lists each chapter once, in order`, async () => {
      const replaced: [string[], string[]][] = [];
      for (const count of [3, 150, 200, 255]) {
        const all = ids(count, "chap");
        replaced.push(await listed(all, all, () => fresh(count)));
      }
      for (const [chapters, entries] of replaced) {
        expect(entries).toStrictEqual(chapters);
        expect(new Set(entries).size).toBe(entries.length);
      }
      expect(replaced.map(([chapters]) => chapters.length)).toStrictEqual([
        3, 150, 200, 255,
      ]);

      const full = ids(255);
      const [chapters, entries] = await listed(full, full, (all) => [
        ...all.slice(0, 100),
        { startTimeMs: 100_000, endTimeMs: 101_000 },
        ...all.slice(101),
      ]);
      expect(entries).toStrictEqual(chapters);
      expect(entries).toHaveLength(255);
    });

    it(`[${backend}] a table of contents that named other chapters is set right`, async () => {
      expect(
        await listed(["chap0", "chap1"], ["ch0", "ch1"], (all) => [
          ...all,
          { startTimeMs: 2000, endTimeMs: 3000 },
        ]),
      ).toStrictEqual([
        ["chap0", "chap1", "chap2"],
        ["chap0", "chap1", "chap2"],
      ]);
    });

    it(`[${backend}] the table of contents follows new times, unless it had an order of its own`, async () => {
      const swap: Edit = ([one, two]) => [
        { ...one, startTimeMs: 1000, endTimeMs: 2000 },
        { ...two, startTimeMs: 0, endTimeMs: 1000 },
      ];
      expect([
        await listed(["a", "b"], ["a", "b"], swap),
        await listed(["a", "b"], ["b", "a"], (all) => all),
      ]).toStrictEqual([
        [
          ["b", "a"],
          ["b", "a"],
        ],
        [
          ["a", "b"],
          ["b", "a"],
        ],
      ]);
    });

    it(`[${backend}] chapters with an empty or Latin-1 ID keep their frames`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const withId = (id: Uint8Array) =>
        cat(
          id,
          Uint8Array.of(0),
          ...[0, 1000, NO_OFFSET, NO_OFFSET].map(u32),
          frame(4, "WXXX", enc.encode("\0d\0http://x")),
        );
      const shown: unknown[] = [];
      for (const id of [
        new Uint8Array(0),
        Uint8Array.of(0x63, 0xe9),
        enc.encode("c\u00e9\u4e2d"),
      ]) {
        const data = withId(id);
        const file = await tl.open(await mp3With(4, [["CHAP", data]]));
        const chapters = file.getChapters();
        file.setChapters(chapters);
        file.save();
        const kept = Buffer.from(file.getFileBuffer()).includes(
          Buffer.from(data),
        );
        shown.push([chapters[0].id, kept]);
        file.dispose();
      }
      expect(shown).toStrictEqual([
        ["", true],
        ["c\u00e9", true],
        ["c\u00e9\u4e2d", true],
      ]);
    });

    it(`[${backend}] chapters that share an ID keep their frames when all move`, async () => {
      const source = await mp3With(
        4,
        [0, 1000, 2000].map((start): [string, Uint8Array] => [
          "CHAP",
          cat(
            bare("same", start),
            frame(4, "WXXX", enc.encode(`\0d\0http://${start}`)),
          ),
        ]),
      );
      const { chapters } = await edited(backend, source, (file) =>
        file.setChapters(
          file.getChapters().map((c) => ({
            ...c,
            startTimeMs: c.startTimeMs + 1000,
            endTimeMs: (c.endTimeMs ?? 0) + 1000,
          })),
        ),
      );
      expect(
        chapters.map(({ times, rest }) => [times[0], rest[0][1]]),
      ).toStrictEqual([
        [1000, "\0d\0http://0"],
        [2000, "\0d\0http://1000"],
        [3000, "\0d\0http://2000"],
      ]);
    });

    // taglib-mfmy.49.2 (Charles, 2026-12-19): moving one chapter must not change
    // another of its ID, titled or not.
    it(`[${backend}] a chapter moved past another of its ID keeps its frames`, async () => {
      const shared = (start: number, mark: string, title: string) =>
        cat(
          enc.encode("same\0"),
          ...[start, start + 1000, NO_OFFSET, NO_OFFSET].map(u32),
          ...(title === "" ? [] : [frame(4, "TIT2", enc.encode(`\0${title}`))]),
          frame(4, "WXXX", enc.encode(`\0d\0http://${mark}`)),
        );
      const results: unknown[] = [];
      for (const [first, second] of [
        ["A", "B"],
        ["", ""],
      ]) {
        const source = await mp3With(4, [
          ["CHAP", shared(0, "first", first)],
          ["CHAP", shared(1000, "second", second)],
        ]);
        const { chapters } = await edited(backend, source, (file) =>
          file.setChapters(
            file
              .getChapters()
              .map((c) =>
                c.startTimeMs === 0
                  ? { ...c, startTimeMs: 3000, endTimeMs: 4000 }
                  : c,
              ),
          ),
        );
        results.push(
          chapters
            .map(({ times, rest }) => [
              times[0],
              rest.find(([id]) => id === "WXXX")?.[1],
            ])
            .sort((x, y) => Number(x[0]) - Number(y[0])),
        );
      }
      const moved = [
        [1000, "\0d\0http://second"],
        [3000, "\0d\0http://first"],
      ];
      expect(results).toStrictEqual([moved, moved]);
    });

    it(`[${backend}] a chapter inside a chapter keeps its frames`, async () => {
      const inner = chapter(4, "in", [0, 500], "Inner");
      const source = await mp3With(4, [
        ["CHAP", cat(bare("out", 0), frame(4, "CHAP", inner))],
      ]);
      const { chapters } = await edited(backend, source);
      expect(chapters.map(({ rest }) => rest)).toStrictEqual([
        [["CHAP", latin1(inner)]],
      ]);
    });

    it(`[${backend}] an encrypted chapter is never dropped silently`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const plain = frame(4, "CHAP", bare("c1", 0));
      const secret = frame(4, "CHAP", enc.encode("\u0080secret bytes"), 0x04);
      const body = cat(plain, secret);
      const file = await tl.open(
        cat(
          enc.encode("ID3"),
          Uint8Array.of(4, 0, 0),
          syncsafe(body.length),
          body,
          new Uint8Array(await readFile(FIXTURE_PATH.mp3)).subarray(-40_000),
        ),
      );
      try {
        file.setChapters(
          file.getChapters().map((c) => ({ ...c, title: "New" })),
        );
        expect(file.save()).toBe(true);
        const out = Buffer.from(file.getFileBuffer());
        expect(out.includes(Buffer.from(secret))).toBe(true);
        expect(file.getChapters().map((c) => c.title)).toStrictEqual(["New"]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a grouped frame in a later tag's chapter keeps its bytes`, async () => {
      const subtitle = frame(4, "TIT3", enc.encode("\u0007\0text"), 0x40);
      const only = async (frames: [string, Uint8Array][]) => {
        const file = await mp3With(4, frames);
        return file.subarray(0, 10 + readSyncsafe(file, 6));
      };
      const source = cat(
        await only([["CHAP", chapter(4, "c1", [0, 1000], "One")]]),
        await only([["CHAP", cat(bare("c1", 0), subtitle)]]),
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)).subarray(-40_000),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      // The copies of c1 are one chapter in the folded tag (taglib-mfmy.85).
      // An edit beside it keeps the frame; one of the chapter refuses, as in a
      // file with one tag, for TagLib would write the frame anew.
      const file = await tl.open(source.slice());
      const renamed = await tl.open(source.slice());
      try {
        file.setProperty("composer", "Edited");
        expect(file.save()).toBe(true);
        const saved = file.getFileBuffer();
        renamed.setChapters(
          renamed.getChapters().map((c) => ({ ...c, title: "New" })),
        );
        expect({
          tags: Buffer.from(saved.subarray(10)).includes(Buffer.from("ID3")),
          kept: Buffer.from(saved).includes(Buffer.from(subtitle)),
          titles: file.getChapters().map((c) => c.title),
        }).toStrictEqual({ tags: false, kept: true, titles: ["One"] });
        expect(() => renamed.save()).toThrow(/TIT3.*removeId3v2Frames/);
      } finally {
        file.dispose();
        renamed.dispose();
      }
    });

    it(`[${backend}] a frame too short for its stated length is not dropped from a chapter`, async () => {
      // TagLib makes no frame of it, nor of those behind it (taglib-mfmy.92).
      const short = frame(4, "XXXX", enc.encode("ab"), 0x01);
      const subtitle = frame(4, "TIT3", enc.encode("\0sub"));
      const held = cat(bare("a", 0), short, subtitle);
      const source = await mp3With(4, [["CHAP", held]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      try {
        file.setProperty("artist", "New");
        file.save();
        expect(
          Buffer.from(file.getFileBuffer()).includes(Buffer.from(held)),
        ).toBe(true);
        // An edit of the chapter would have to write the frame anew.
        file.setChapters(
          file.getChapters().map((each) => ({ ...each, title: "New" })),
        );
        expect(() => file.save()).toThrow(/CHAP|XXXX/);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a frame with an invalid ID in a chapter hides none behind it`, async () => {
      const inside = cat(
        frame(4, "TIT2", enc.encode("\0One")),
        frame(4, "Txyz", enc.encode("\0Value")),
        frame(4, "WXXX", enc.encode("\0link\0https://example.com")),
      );
      const source = await mp3With(4, [["CHAP", cat(bare("c1", 0), inside)]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source);
      try {
        file.save({ id3v2Version: 3 });
        const saved = Buffer.from(file.getFileBuffer()).toString("latin1");
        expect(saved.includes("https://example.com")).toStrictEqual(true);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a chapter with neither an ID nor a frame keeps its times`, async () => {
      const source = await mp3With(4, [["CHAP", bare("", 5000)]]);
      const { chapters } = await edited(backend, source);
      expect(chapters.map(({ id, times }) => [id, times])).toStrictEqual([
        ["", [5000, 6000]],
      ]);
    });

    it(`[${backend}] an empty table inside another stays listed`, async () => {
      const source = await mp3With(4, [
        ["CHAP", bare("c1", 0)],
        ["CTOC", table("top", ["c1", "none"])],
        ["CTOC", table("none", [])],
      ]);
      const result = await edited(backend, source, (file) =>
        file.setChapters(
          file.getChapters().map((c) => ({ ...c, title: "New" })),
        ),
      );
      expect(
        result.contents.map(({ id, children }) => [id, children]),
      ).toStrictEqual([
        ["top", ["c1", "none"]],
        ["none", []],
      ]);
    });

    it(`[${backend}] raw chapters with compressed frames do not use up a limit`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const large = cat(
        syncsafe(3_000_000),
        deflateSync(
          cat(
            enc.encode("\0image/png\0\u0003\0"),
            new Uint8Array(2_999_987).fill(7),
          ),
        ),
      );
      const raw = cat(bare("c1", 0), frame(4, "APIC", large, 0x09));
      const source = await mp3With(4, []);
      for (let i = 0; i < 24; i++) {
        const file = await tl.open(source.slice());
        file.setId3v2Frames("CHAP", [raw]);
        expect(file.save(), `file ${i}`).toBe(true);
        file.dispose();
      }
    });

    it(`[${backend}] thousands of new chapters are written in good time`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const all = ids(8000, "chap").map((id, i): [string, Uint8Array] => [
        "CHAP",
        bare(id, i),
      ]);
      const file = await tl.open(await mp3With(4, all));
      try {
        const start = cpuTime();
        file.setChapters(fresh(8000));
        // 2 s when every new ID was looked up in a list.
        expect(cpuTime() - start).toBeLessThan(700);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a chapter with a grouped frame inside keeps its bytes`, async () => {
      const grouped = cat(
        enc.encode("c1\0"),
        ...[0, 1000, NO_OFFSET, NO_OFFSET].map(u32),
        frame(4, "TIT3", enc.encode("\u0007\0text"), 0x40),
      );
      const source = await mp3With(4, [["CHAP", grouped]]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source);
      try {
        file.setProperty("composer", "Edited");
        expect(file.save()).toBe(true);
        expect(
          Buffer.from(file.getFileBuffer()).includes(
            Buffer.from(frame(4, "CHAP", grouped)),
          ),
        ).toBe(true);
      } finally {
        file.dispose();
      }
    });
  }
});
