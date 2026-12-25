/**
 * MP3 save options (taglib-oxav): ID3v2 version targeting and ID3v1 control.
 *
 * Both are TagLib save() parameters that taglib-wasm previously hardcoded
 * (v2.4 + ID3v1 duplicate sync). The tests assert the on-disk shape directly —
 * the ID3v2 header version byte, ID3v1's trailing TAG block, and the frame
 * IDs after a v2.3 downgrade — so they mean the same thing on both backends.
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { cleanupTempFiles, createTempFile } from "./test-utils.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { setBufferMode } from "../src/simple/config.ts";
import { clearTags } from "../src/simple/tag-operations.ts";
import type { SaveOptions } from "../src/types/save-options.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

const taglibs = {} as Record<Backend, TagLib>;

beforeAll(async () => {
  for (const backend of BACKENDS) {
    taglibs[backend] = await TagLib.initialize({ forceWasmType: backend });
  }
});

afterAll(cleanupTempFiles);

async function tempMp3(): Promise<string> {
  const src = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const tmp = await createTempFile(".mp3");
  await writeFile(tmp, src);
  return tmp;
}

/** ID3v2 version from the leading header ("ID3" + version byte). */
function id3v2Version(buf: Uint8Array): number {
  expect(String.fromCharCode(buf[0], buf[1], buf[2])).toStrictEqual("ID3");
  return buf[3];
}

/** The trailing ID3v1 block, when present. */
function id3v1(
  buf: Uint8Array,
): { title: string; artist: string; album: string } | undefined {
  if (buf.length < 128) return undefined;
  const tag = buf.subarray(buf.length - 128);
  if (
    tag[0] !== 0x54 /* T */ ||
    tag[1] !== 0x41 /* A */ ||
    tag[2] !== 0x47 /* G */
  ) {
    return undefined;
  }
  const text = new TextDecoder("latin1");
  const field = (start: number, length: number) =>
    text
      .decode(tag.subarray(start, start + length))
      .replace(/\0+$/, "")
      .trimEnd();
  return {
    title: field(3, 30),
    artist: field(33, 30),
    album: field(63, 30),
  };
}

interface Step {
  title: string;
  year?: number;
  options?: SaveOptions;
}

/** Apply each step to a fresh fixture copy, saving between steps. */
async function saveSteps(
  backend: Backend,
  steps: readonly Step[],
): Promise<Uint8Array> {
  const path = await tempMp3();
  const file = await taglibs[backend].open(path);
  let buf: Uint8Array;
  try {
    for (const step of steps) {
      file.tag().setTitle(step.title);
      if (step.year !== undefined) file.tag().setYear(step.year);
      expect(file.save(step.options), `${backend}: save failed`).toStrictEqual(
        true,
      );
    }
    buf = file.getFileBuffer();
  } finally {
    file.dispose();
    await rm(path).catch(() => {});
  }
  return buf;
}

async function readTitle(backend: Backend, buf: Uint8Array): Promise<string> {
  const file = await taglibs[backend].open(buf);
  try {
    return file.tag().title ?? "";
  } finally {
    file.dispose();
  }
}

describe("MP3 save options (taglib-oxav)", () => {
  for (const backend of BACKENDS) {
    it(`defaults to ID3v2.4 and makes no ID3v1 tag [${backend}]`, async () => {
      const buf = await saveSteps(backend, [{ title: "Default Title" }]);
      expect(id3v2Version(buf)).toStrictEqual(4);
      expect(id3v1(buf)).toBeUndefined();
    });

    it(`writes ID3v2.3 on request [${backend}]`, async () => {
      const buf = await saveSteps(backend, [
        { title: "V23 Title", year: 2024, options: { id3v2Version: 3 } },
      ]);
      expect(id3v2Version(buf)).toStrictEqual(3);

      // Assert the on-disk frames, not the reparse: TagLib upgrades v2.3
      // frames back to their v2.4 names in memory, so TYER would read as TDRC.
      const text = new TextDecoder("latin1").decode(buf);
      expect(text.includes("TYER")).toStrictEqual(true);
      expect(text.includes("TDRC")).toStrictEqual(false);
    });

    it(`keeps an existing ID3v1 tag untouched [${backend}]`, async () => {
      const buf = await saveSteps(backend, [
        { title: "First Title", options: { id3v1: "write" } },
        { title: "Second Title", options: { id3v1: "keep" } },
      ]);
      expect(id3v1(buf)?.title).toStrictEqual("First Title");
      expect(await readTitle(backend, buf)).toStrictEqual("Second Title");
    });

    it(`updates ID3v1 on an explicit write [${backend}]`, async () => {
      const buf = await saveSteps(backend, [
        { title: "First Title", options: { id3v1: "write" } },
        { title: "Second Title", options: { id3v1: "write" } },
      ]);
      expect(id3v1(buf)?.title).toStrictEqual("Second Title");
    });

    it(`removes ID3v1 on request [${backend}]`, async () => {
      const buf = await saveSteps(backend, [
        { title: "First Title", options: { id3v1: "write" } },
        { title: "Second Title", options: { id3v1: "remove" } },
      ]);
      expect(id3v1(buf)).toBeUndefined();
      expect(await readTitle(backend, buf)).toStrictEqual("Second Title");
    });

    it(`combines version and ID3v1 options [${backend}]`, async () => {
      const buf = await saveSteps(backend, [
        {
          title: "Combined Title",
          year: 2024,
          options: { id3v2Version: 3, id3v1: "remove" },
        },
      ]);
      expect(id3v2Version(buf)).toStrictEqual(3);
      expect(id3v1(buf)).toBeUndefined();
    });

    it(`honors saveToFile options [${backend}]`, async () => {
      const path = await tempMp3();
      try {
        const file = await taglibs[backend].open(path);
        try {
          file.tag().setTitle("File Title");
          await file.saveToFile(undefined, {
            id3v2Version: 3,
            id3v1: "remove",
          });
        } finally {
          file.dispose();
        }
        const buf = new Uint8Array(await readFile(path));
        expect(id3v2Version(buf)).toStrictEqual(3);
        expect(id3v1(buf)).toBeUndefined();
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }

  it("ignores ID3 options on non-MP3 formats", async () => {
    const buf = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    const file = await taglibs.wasi.open(buf);
    try {
      file.tag().setTitle("M4A Title");
      expect(file.save({ id3v2Version: 3, id3v1: "remove" })).toStrictEqual(
        true,
      );
      expect(file.tag().title).toStrictEqual("M4A Title");
    } finally {
      file.dispose();
    }
  });
});

// ID3v2.3 has no frame for some ID3v2.4 text, and TYER holds only four
// digits. TagLib's conversion cut or dropped such values; a TXXX frame now
// carries them, named as other taggers name it (taglib-ekbg). Frames are read
// from the saved bytes.
describe("an ID3v2.3 save keeps text its own frames cannot hold", () => {
  type Frames = Array<[id: string, text: string]>;

  /** [id, text] per text frame; TXXX as "description=values"; NUL as "|". */
  function framesOf(bytes: Uint8Array): Frames {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const syncsafe = (at: number) =>
      (bytes[at] << 21) |
      (bytes[at + 1] << 14) |
      (bytes[at + 2] << 7) |
      bytes[at + 3];
    const end = 10 + syncsafe(6);
    const frames: Frames = [];
    for (let at = 10; at + 10 < end && bytes[at] !== 0;) {
      const id = String.fromCharCode(...bytes.subarray(at, at + 4));
      const size = bytes[3] === 4 ? syncsafe(at + 4) : view.getUint32(at + 4);
      const body = bytes.subarray(at + 10, at + 10 + size);
      if (id.startsWith("T")) {
        const wide = body[0] === 1 || body[0] === 2;
        const text = new TextDecoder(wide ? "utf-16le" : "utf-8", {
          ignoreBOM: true,
        })
          .decode(body.subarray(1))
          .replaceAll("\uFEFF", "")
          .replace(/\0+$/, "");
        frames.push([
          id,
          id === "TXXX"
            ? text.replace("\0", "=").replaceAll("\0", "|")
            : text.replaceAll("\0", "|"),
        ]);
      }
      at += 10 + size;
    }
    return frames;
  }

  function tagged(major: 3 | 4, frames: Frames): Uint8Array {
    const enc = new TextEncoder();
    const body = Buffer.concat(
      frames.map(([id, text]) => {
        const value = enc.encode(`\u0003${text}`);
        const head = Buffer.alloc(10);
        head.write(id, "latin1");
        head.writeUInt32BE(value.length, 4); // under 128, so also syncsafe
        return Buffer.concat([head, value]);
      }),
    );
    const size = [21, 14, 7, 0].map((shift) => (body.length >> shift) & 0x7f);
    return new Uint8Array(
      Buffer.concat([
        Buffer.from("ID3"),
        Buffer.from([major, 0, 0, ...size]),
        body,
        audio,
      ]),
    );
  }

  let audio: Uint8Array;
  beforeAll(async () => {
    const source = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const size =
      (source[6] << 21) | (source[7] << 14) | (source[8] << 7) | source[9];
    audio = source.subarray(10 + size);
  });

  async function saveAs(
    backend: Backend,
    source: Uint8Array,
    id3v2Version: 3 | 4,
    properties: Record<string, string[]> = {},
  ): Promise<Uint8Array> {
    const file = await taglibs[backend].open(source.slice());
    try {
      file.setProperties(properties);
      expect(file.save({ id3v2Version, id3v1: "remove" })).toStrictEqual(true);
      return file.getFileBuffer();
    } finally {
      file.dispose();
    }
  }

  async function read(backend: Backend, bytes: Uint8Array, key: string) {
    const file = await taglibs[backend].open(bytes.slice());
    try {
      return file.properties()[key];
    } finally {
      file.dispose();
    }
  }

  /** Property, values, the v2.3 frames they take. */
  const CASES: ReadonlyArray<[string, string[], Frames]> = [
    // Nothing is lost: standard frames only.
    ["date", ["1986"], [["TYER", "1986"]]],
    [
      "date",
      ["1986-03-25"],
      [
        ["TYER", "1986"],
        ["TDAT", "2503"],
      ],
    ],
    ["genre", ["Rock"], [["TCON", "Rock"]]],
    ["genre", ["Rock", "Techno"], [["TCON", "(17)(18)"]]],
    ["originalDate", ["1986"], [["TORY", "1986"]]],
    // "((" is the ID3v2.3 escape for a text genre that starts with "(".
    ["genre", ["(Live)"], [["TCON", "((Live)"]]],
    ["genre", ["Rock", "(Live)"], [["TCON", "(17)((Live)"]]],
    ["genre", ["255"], [["TCON", "(255)"]]],
    // The standard frame holds part of the value.
    [
      "date",
      ["1986-03"],
      [
        ["TYER", "1986"],
        ["TXXX", "DATE=1986-03"],
      ],
    ],
    [
      "originalDate",
      ["1986-03-25"],
      [
        ["TORY", "1986"],
        ["TXXX", "ORIGINALDATE=1986-03-25"],
      ],
    ],
    [
      "genre",
      ["Chillwave", "Rock", "Shoegazing"],
      [
        ["TCON", "(17)Chillwave"],
        ["TXXX", "GENRE=Chillwave|Rock|Shoegazing"],
      ],
    ],
    // It holds nothing true: "unkn" is not written.
    ["date", ["unknown"], [["TXXX", "DATE=unknown"]]],
    ["date", ["n/a"], [["TXXX", "DATE=n/a"]]],
    ["date", ["circa 1986"], [["TXXX", "DATE=circa 1986"]]],
    // ID3v2.3 has no such frame; mood and RELEASEDATE are Picard's names.
    ["mood", ["Calm"], [["TXXX", "mood=Calm"]]],
    ["releaseDate", ["1986-03"], [["TXXX", "RELEASEDATE=1986-03"]]],
    ["DISCSUBTITLE", ["Live"], [["TXXX", "DISCSUBTITLE=Live"]]],
  ];

  for (const backend of BACKENDS) {
    it(`[${backend}] writes a TXXX only for what would be lost`, async () => {
      const results: unknown[] = [];
      for (const [key, values] of CASES) {
        const saved = await saveAs(backend, tagged(4, []), 3, {
          [key]: values,
        });
        results.push([key, values, new Set(framesOf(saved).map(String))]);
      }
      expect(results).toStrictEqual(
        CASES.map(([key, values, frames]) => [
          key,
          values,
          new Set(frames.map(String)),
        ]),
      );
    });

    it(`[${backend}] reads back what an ID3v2.4 save reads, and stays stable`, async () => {
      const differing: unknown[] = [];
      for (const [key, values] of CASES) {
        const v24 = await saveAs(backend, tagged(4, []), 4, { [key]: values });
        const v23 = await saveAs(backend, tagged(4, []), 3, { [key]: values });
        const want = await read(backend, v24, key);
        const got = await read(backend, v23, key);
        const again = await saveAs(backend, v23, 3);
        const v24Again = await saveAs(backend, v23, 4);
        const upgraded = await read(backend, v24Again, key);
        const leftover = framesOf(v24Again).some(([id]) => id === "TXXX");
        if (
          JSON.stringify(want) !== JSON.stringify(got) ||
          Buffer.compare(v23, again) !== 0 ||
          JSON.stringify(want) !== JSON.stringify(upgraded) ||
          leftover
        ) {
          differing.push([key, values, { want, got, upgraded, leftover }]);
        }
      }
      expect(differing).toStrictEqual([]);
    });

    it(`[${backend}] reads the ID3v2.3 escape "((" and writes it only there`, async () => {
      const results: unknown[] = [];
      const genres = ["(Live)", "((Intro", "(((x)"];
      for (const genre of genres) {
        const source = tagged(3, [["TCON", `(${genre}`]]);
        const v24 = await saveAs(backend, source, 4);
        const v24Again = await saveAs(backend, v24, 4);
        const v23 = await saveAs(backend, v24Again, 3);
        results.push([
          await read(backend, source, "genre"),
          framesOf(v24),
          await read(backend, v24Again, "genre"),
          framesOf(v23),
        ]);
      }
      expect(results).toStrictEqual(
        genres.map((genre) => [
          [genre],
          [["TCON", genre]],
          [genre],
          [["TCON", `(${genre}`]],
        ]),
      );
    });

    it(`[${backend}] a TXXX of the same name is taken in once`, async () => {
      const inputs: Array<[Frames, string, string[]]> = [
        [
          [
            ["TCON", "a\u0000b"],
            ["TXXX", "GENRE\u0000Rock"],
          ],
          "genre",
          ["a", "b", "Rock"],
        ],
        [
          [
            ["TCON", "17\u0000Chillwave\u0000Shoegazing"],
            ["TXXX", "GENRE\u0000Jazz"],
          ],
          "genre",
          ["Rock", "Chillwave", "Shoegazing", "Jazz"],
        ],
        [
          [
            ["TDRC", "1986-03"],
            ["TXXX", "DATE\u0000other"],
          ],
          "date",
          ["1986-03", "other"],
        ],
      ];
      const results: unknown[] = [];
      for (const [frames, key] of inputs) {
        const v23 = await saveAs(backend, tagged(4, frames), 3);
        const v24 = await saveAs(backend, v23, 4);
        results.push([
          await read(backend, v23, key),
          await read(backend, v24, key),
        ]);
      }
      expect(results).toStrictEqual(inputs.map(([, , want]) => [want, want]));
    });

    it(`[${backend}] a TXXX genre TCON cannot show stays where it is`, async () => {
      const source = tagged(3, [["TXXX", "GENRE\u0000255"]]);
      expect([
        await read(backend, source, "genre"),
        await read(backend, await saveAs(backend, source, 4), "genre"),
        await read(backend, await saveAs(backend, source, 3), "genre"),
      ]).toStrictEqual([["255"], ["255"], ["255"]]);
    });

    it(`[${backend}] keeps the credits of every TMCL frame`, async () => {
      const credits = async (bytes: Uint8Array) => [
        await read(backend, bytes, "PERFORMER:GUITAR"),
        await read(backend, bytes, "PERFORMER:BASS"),
      ];
      const saved = await saveAs(
        backend,
        tagged(4, [
          ["TMCL", "Guitar\u0000G1"],
          ["TMCL", "Bass\u0000B1"],
          ["TIPL", "PRODUCER\u0000P1"],
        ]),
        3,
      );
      expect(await credits(saved)).toStrictEqual([["G1"], ["B1"]]);
    });

    it(`[${backend}] an edit replaces the kept value`, async () => {
      const first = await saveAs(backend, tagged(4, []), 3, {
        date: ["1986-03"],
        genre: ["Chillwave", "Shoegazing"],
      });
      const second = await saveAs(backend, first, 3, {
        date: ["1999"],
        genre: [],
      });
      expect(framesOf(second)).toStrictEqual([["TYER", "1999"]]);
    });

    it(`[${backend}] leaves a TXXX frame another tagger wrote for its own use`, async () => {
      // Not what a v2.3 save of the TXXX value would leave beside it.
      const foreign: Frames = [
        ["TYER", "1986"],
        ["TXXX", "DATE\u00002503"],
        ["TCON", "Rock"],
        ["TXXX", "GENRE\u0000Jazz"],
        ["TXXX", "MOOD\u0000Calm"],
      ];
      const saved = await saveAs(backend, tagged(3, foreign), 3);
      const lines = (frames: Frames) =>
        new Set(frames.map(([id, text]) => `${id} ${text.replace("\0", "=")}`));
      expect(lines(framesOf(saved))).toStrictEqual(lines(foreign));
    });
  }
});

// What an ID3v2 version has no place for, or TagLib does not read, stayed out of
// a save in another version (taglib-mfmy.68).
describe("a save in another ID3v2 version keeps odd values", () => {
  type Body = string | Uint8Array;
  type Frames = Array<[id: string, body: Body]>;

  const latin1 = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));
  const raw = (body: Body) =>
    typeof body === "string" ? latin1(`\u0003${body}`) : body;
  /** UTF-16 without the byte order mark it needs. */
  const unmarked = (text: string) =>
    Uint8Array.of(1, ...Buffer.from(text, "utf16le"));
  const MARK_ONLY = Uint8Array.of(1, 0xff, 0xfe);

  function tagged(major: 2 | 3 | 4, frames: Frames): Uint8Array {
    const body = Buffer.concat(
      frames.map(([id, content]) => {
        const value = raw(content);
        // Sizes under 128 are the same in every version.
        const size = [0, 0, 0, value.length].slice(major === 2 ? 1 : 0);
        const flags = major === 2 ? [] : [0, 0];
        return Buffer.concat([
          latin1(id),
          Uint8Array.of(...size, ...flags),
          value,
        ]);
      }),
    );
    const size = [21, 14, 7, 0].map((shift) => (body.length >> shift) & 0x7f);
    const head = Uint8Array.of(0x49, 0x44, 0x33, major, 0, 0, ...size);
    return new Uint8Array(Buffer.concat([head, body, audio]));
  }

  let audio: Uint8Array;
  beforeAll(async () => {
    const source = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const size =
      (source[6] << 21) | (source[7] << 14) | (source[8] << 7) | source[9];
    audio = source.subarray(10 + size);
  });

  async function saveAs(
    backend: Backend,
    source: Uint8Array,
    options?: SaveOptions,
    edit: (file: AudioFile) => void = () => {},
  ): Promise<Uint8Array> {
    const file = await taglibs[backend].open(source.slice());
    try {
      edit(file);
      expect(file.save(options)).toStrictEqual(true);
      return file.getFileBuffer();
    } finally {
      file.dispose();
    }
  }

  async function read<T>(
    backend: Backend,
    bytes: Uint8Array,
    of: (file: AudioFile) => T,
  ): Promise<T> {
    const file = await taglibs[backend].open(bytes.slice());
    try {
      return of(file);
    } finally {
      file.dispose();
    }
  }

  async function clearWith(backend: Backend, bytes: Uint8Array) {
    setBufferMode(backend === "emscripten");
    try {
      return await clearTags(bytes.slice());
    } finally {
      setBufferMode(false);
    }
  }

  /** The roles and names of a file's credits, by the frame that holds them. */
  const credits = (file: AudioFile) =>
    Object.fromEntries(
      ["TIPL", "TMCL"].flatMap((id) =>
        file.getId3v2Frames(id).map(({ data }) => {
          const wide = data[0] === 1;
          const text = new TextDecoder(wide ? "utf-16le" : "latin1", {
            ignoreBOM: true,
          }).decode(data.subarray(1));
          return [id, text.replaceAll("\uFEFF", "").split("\0")];
        }),
      ),
    );

  const holds = (bytes: Uint8Array, part: Uint8Array) =>
    Buffer.from(bytes).includes(Buffer.from(part));

  for (const backend of BACKENDS) {
    it(`[${backend}] a credit without a name is kept`, async () => {
      const cases: Array<
        [2 | 3 | 4, string, string, Record<string, string[]>]
      > = [
        [
          4,
          "TIPL",
          "producer\0P\0extra",
          { TIPL: ["producer", "P"], TMCL: ["extra", ""] },
        ],
        [4, "TMCL", "Guitar\0G\0extra", { TMCL: ["Guitar", "G", "extra", ""] }],
        [2, "IPL", "extra", { TMCL: ["extra", ""] }],
        [3, "IPLS", "Bass\0\0Guitar\0G", { TMCL: ["Bass", "", "Guitar", "G"] }],
      ];
      for (const [major, id, list, want] of cases) {
        const source = tagged(major, [[id, list]]);
        let bytes = source;
        for (const id3v2Version of [3, 3, 4, 4, 3] as const) {
          bytes = await saveAs(backend, bytes, { id3v2Version }, (file) =>
            file.tag().setTitle(`As ${id3v2Version}`),
          );
          expect(
            await read(backend, bytes, credits),
            `${JSON.stringify(list)} as ID3v2.${id3v2Version}`,
          ).toStrictEqual(want);
        }
      }
    });

    it(`[${backend}] a credit without a role hides no other`, async () => {
      const lists: Frames[] = [
        [["TIPL", "\0X\0producer\0P"]],
        [["TMCL", MARK_ONLY]],
      ];
      for (const others of lists) {
        const source = tagged(4, [["TMCL", "Guitar\0G"], ...others]);
        for (const path of [[3], [3, 4], [4, 3, 4]] as const) {
          let bytes = source;
          for (const id3v2Version of path) {
            bytes = await saveAs(backend, bytes, { id3v2Version });
          }
          expect(
            await read(backend, bytes, (f) =>
              f.getProperty("PERFORMER:GUITAR"),
            ),
            `as ${path.join()}`,
          ).toStrictEqual(["G"]);
        }
      }
    });

    it(`[${backend}] a date with a time keeps its text behind one that is no year`, async () => {
      const source = tagged(4, [["TDRC", "192\x002009-06-22T20:07"]]);
      let bytes = source;
      for (const id3v2Version of [3, 4, 3, 4] as const) {
        bytes = await saveAs(backend, bytes, { id3v2Version });
        expect(
          await read(backend, bytes, (f) => f.getProperty("date")),
        ).toStrictEqual(["192", "2009-06-22 20:07"]);
      }
      expect(holds(bytes, latin1("2009-06-22T20:07"))).toBe(true);
    });

    it(`[${backend}] a name stays with its role behind one without`, async () => {
      const source = tagged(3, [["IPLS", "Bass\0\0Guitar\0G"]]);
      const shown = (file: AudioFile) => file.getProperty("PERFORMER:GUITAR");
      expect([
        await read(backend, source, shown),
        await read(
          backend,
          await saveAs(backend, source, { id3v2Version: 4 }),
          shown,
        ),
      ]).toStrictEqual([["G"], ["G"]]);
    });

    it(`[${backend}] text that cannot be decoded keeps its bytes`, async () => {
      const lost: string[] = [];
      for (const [major, ids] of [
        [2, ["TYE", "TOR", "IPL", "TCO", "TT2"]],
        [3, ["TYER", "TORY", "IPLS", "TCON", "TIT2"]],
        [
          4,
          [
            "TDRC",
            "TYER",
            "TDOR",
            "TORY",
            "TIPL",
            "TMCL",
            "TCON",
            "TMOO",
          ].concat("TDRL", "TIT2"),
        ],
      ] as const) {
        for (const id of ids) {
          for (const body of [unmarked("1999"), latin1("\x03\xff\xfd99")]) {
            const beside: Frames = major === 4 ? [["TDRC", "2003"]] : [];
            const source = tagged(major, [...beside, [id, body]]);
            for (const path of [[3], [4], [3, 4], [4, 3], [3, 4, 3]] as const) {
              let bytes = source;
              for (const id3v2Version of path) {
                bytes = await saveAs(backend, bytes, { id3v2Version });
              }
              const date = await read(backend, bytes, (f) =>
                f.getProperty("date"),
              );
              const same = major !== 4 || String(date) === "2003";
              if (!holds(bytes, body) || !same) {
                lost.push(
                  `v2.${major} ${id} as ${path.join()}: ${body.join()}, ${String(date)}`,
                );
              }
            }
          }
        }
      }
      expect(lost).toStrictEqual([]);
    });

    it(`[${backend}] an edit replaces text that cannot be decoded`, async () => {
      const body = unmarked("Old");
      const source = tagged(4, [["TIT2", body]]);
      for (const id3v2Version of [3, 4] as const) {
        const bytes = await saveAs(backend, source, { id3v2Version }, (file) =>
          file.tag().setTitle("New"),
        );
        expect([
          await read(backend, bytes, (f) => [
            f.tag().title,
            f.getId3v2Frames("TIT2").length,
          ]),
          holds(bytes, body),
        ]).toStrictEqual([["New", 1], false]);
      }
    });

    it(`[${backend}] a day beside a year that states its own is kept`, async () => {
      const cases: Array<[Frames, string[], string[]]> = [
        [
          [
            ["TYER", "2003-05-06"],
            ["TDAT", "0302"],
          ],
          ["2003-05-06"],
          ["0302"],
        ],
        [
          [
            ["TYER", "2003-05-06T10:20"],
            ["TDAT", "0302"],
            ["TIME", "1530"],
          ],
          ["2003-05-06 10:20"],
          ["0302", "1530"],
        ],
        // Two days in one frame: the date takes in the first.
        [
          [
            ["TYER", "2003"],
            ["TDAT", "0605\x000302"],
          ],
          ["2003-05-06"],
          ["0605\x000302"],
        ],
        // The date takes these in.
        [
          [
            ["TYER", "2003"],
            ["TDAT", "0605"],
            ["TIME", "1020"],
          ],
          ["2003-05-06 10:20"],
          [],
        ],
      ];
      for (const [frames, date, days] of cases) {
        const older = frames.map(([id, body]): [string, Body] => [
          id.replace("TYER", "TYE").slice(0, 3),
          body,
        ]);
        for (const source of [tagged(3, frames), tagged(2, older)]) {
          for (const path of [
            [undefined],
            [4],
            [3],
            [4, 3],
            [3, 4, 3],
          ] as const) {
            let bytes = source;
            for (const id3v2Version of path) {
              bytes = await saveAs(
                backend,
                bytes,
                id3v2Version && { id3v2Version },
                (file) => file.tag().setTitle(`As ${id3v2Version}`),
              );
            }
            // The day and time that ID3v2.3 writes for the date are not beside it.
            const own = new Set(["0605", "1020"]);
            const kept = await read(backend, bytes, (file) => [
              file.getProperty("date"),
              ["TDAT", "TIME", "PRIV"]
                .flatMap((id) => file.getId3v2Frames(id))
                .map(({ data }) =>
                  Buffer.from(data)
                    .toString("latin1")
                    .replace(/^taglib-wasm:....\0/, "")
                    .slice(1),
                )
                .filter((text) => !own.has(text.replace(/[\0\xff\xfe]/g, ""))),
            ]);
            expect(
              kept,
              `v2.${source[3]} ${JSON.stringify(frames)} as ${path.join()}`,
            ).toStrictEqual([date, days]);
          }
        }
      }
    });

    it(`[${backend}] clearing the tags takes text that cannot be decoded`, async () => {
      const body = unmarked("1999");
      const left: string[] = [];
      for (const id of ["TCOP", "TBPM", "TMOO", "TDOR", "TDRC", "GRP1"]) {
        const source = tagged(4, [
          [id, body],
          ["TALB", "Album"],
        ]);
        const older = await saveAs(backend, source, { id3v2Version: 3 });
        for (const bytes of [source, older]) {
          const cleared = await clearWith(backend, bytes);
          if (!holds(bytes, body)) left.push(`no ${id} in v2.${bytes[3]}`);
          if (holds(cleared, body)) left.push(`${id} of v2.${bytes[3]}`);
        }
      }
      expect(left).toStrictEqual([]);
    });

    it(`[${backend}] clearing the tags takes credits that no property names`, async () => {
      const name = "ZZQXJ";
      const held = (bytes: Uint8Array) =>
        holds(bytes, latin1(name)) || holds(bytes, unmarked(name).subarray(1));
      const roleless = latin1(`\u0003\0${name}\0Bass\0${name}`);
      const cases: Frames = [
        ["TIPL", roleless],
        ["TMCL", roleless],
        ["TIPL", unmarked(name)],
        ["TMCL", unmarked(name)],
        ["IPLS", unmarked(name)],
        ["IPLS", `mix\0${name}`],
        ["PRIV", latin1(`taglib-wasm:TIPL\0\u0003${name}`)],
      ];
      const others = latin1("someone@example.com\0data");
      const wrong: string[] = [];
      const check = async (what: string, source: Uint8Array) => {
        const cleared = await clearWith(backend, source);
        if (!held(source)) wrong.push(`${what}: not stored`);
        if (held(cleared)) wrong.push(`${what}: left`);
        if (!holds(cleared, others)) wrong.push(`${what}: took another's PRIV`);
      };
      const files = {
        mp3: FIXTURE_PATH.mp3,
        flac: FIXTURE_PATH.flac,
        wav: FIXTURE_PATH.wav,
        aiff: "tests/test-files/aiff/kiss-snippet.aiff",
        tta: "tests/test-files/tta/kiss-snippet.tta",
      };
      for (const [id, body] of cases) {
        for (const [format, path] of Object.entries(files)) {
          const plain = new Uint8Array(await readFile(path));
          const source = await saveAs(backend, plain, undefined, (file) => {
            file.setId3v2Frames("PRIV", [others]);
            file.setId3v2Frames(
              id,
              id === "PRIV" ? [others, raw(body)] : [raw(body)],
            );
          });
          await check(`${id} in ${format}`, source);
        }
        const first = tagged(4, [
          ["TIT2", "First"],
          ["PRIV", others],
        ]);
        const second = tagged(4, [[id, body]]);
        const stacked = new Uint8Array(
          Buffer.concat([first.subarray(0, -audio.length), second]),
        );
        await check(`${id} in a second tag`, stacked);
        for (const major of [3, 4] as const) {
          const older = await saveAs(backend, stacked, { id3v2Version: major });
          await check(`${id} saved as v2.${major}`, older);
        }
      }
      expect(wrong).toStrictEqual([]);
    });

    it(`[${backend}] a named field DATE without a time reads as it is stored`, async () => {
      for (const text of ["TBA", "Tuesday", "OCT 1999"]) {
        const source = tagged(3, [["TXXX", `DATE\0${text}`]]);
        const later = await saveAs(backend, source, { id3v2Version: 4 });
        const date = (file: AudioFile) => file.getProperty("date");
        expect([
          await read(backend, source, date),
          await read(backend, later, date),
          holds(later, latin1(text)),
        ]).toStrictEqual([[text], [text], true]);
      }
    });

    it(`[${backend}] text of NULs is empty, and takes no memory per NUL`, async () => {
      const nuls = new Uint8Array(4 * 1024 * 1024);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(nuls.length);
      const packed = Buffer.concat([length, deflateSync(nuls)]);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(packed.length);
      const frame = Buffer.concat([
        latin1("TIT2"),
        size,
        Uint8Array.of(0, 0x80),
        packed,
      ]);
      const tagSize = [21, 14, 7, 0].map((n) => (frame.length >> n) & 0x7f);
      const head = Uint8Array.of(0x49, 0x44, 0x33, 3, 0, 0, ...tagSize);
      const long = new Uint8Array(Buffer.concat([head, frame, audio]));
      const before = process.memoryUsage().rss;
      expect(await read(backend, long, (f) => f.tag().title)).toBe("");
      const grown = process.memoryUsage().rss - before;
      expect(grown).toBeLessThan(150 * 1024 * 1024);

      const oneNul = tagged(3, [["TYER", Uint8Array.of(1, 0xff, 0xfe, 0)]]);
      const saved = await saveAs(backend, oneNul, { id3v2Version: 3 }, (file) =>
        file.tag().setTitle("New"),
      );
      expect(holds(saved, latin1("taglib-wasm:"))).toBe(false);
    });

    it(`[${backend}] a day that the date states is not kept twice`, async () => {
      const source = tagged(3, [
        ["TYER", "2003-05-06T10:20"],
        ["TDAT", "0605"],
        ["TIME", "1020"],
      ]);
      let bytes = source;
      for (const id3v2Version of [4, 3, 4] as const) {
        bytes = await saveAs(backend, bytes, { id3v2Version });
        expect(
          await read(backend, bytes, (f) => [
            f.getProperty("date"),
            f.getId3v2Frames("PRIV").length,
          ]),
        ).toStrictEqual([["2003-05-06 10:20"], 0]);
      }
    });

    it(`[${backend}] Apple's text frames that cannot be decoded keep their bytes`, async () => {
      const body = unmarked("Old");
      const lost: string[] = [];
      for (const id of ["GRP1", "MVNM", "MVIN", "WFED"]) {
        let bytes = tagged(3, [[id, body]]);
        for (const id3v2Version of [4, 3] as const) {
          bytes = await saveAs(backend, bytes, { id3v2Version });
          if (!holds(bytes, body)) lost.push(`${id} as ${id3v2Version}`);
        }
      }
      expect(lost).toStrictEqual([]);
    });

    // The language, a description and a text, each in UTF-16 with or without its mark.
    const wide = (value: string, isMarked: boolean) =>
      Buffer.concat([
        Buffer.from(isMarked ? [0xff, 0xfe] : []),
        Buffer.from(value, "utf16le"),
      ]);
    const END = Buffer.alloc(2);
    const described = (
      id: string,
      description: Uint8Array,
      text: Uint8Array,
    ): [string, Uint8Array] => [
      id,
      new Uint8Array(
        Buffer.concat([
          Buffer.from([1]),
          Buffer.from(id === "TXXX" ? "" : "eng"),
          description,
          END,
          text,
        ]),
      ),
    ];
    const FIELDS = [
      ["COMM", "COMMENT"],
      ["USLT", "LYRICS"],
      ["TXXX", "MY FIELD"],
    ] as const;
    /** The \a id frame that shows as \a key, whose text has no mark. */
    const hidden = (id: string, key: string) =>
      described(
        id,
        wide(id === "TXXX" ? key : "", true),
        wide("Old text", false),
      );

    it(`[${backend}] comments, lyrics and named fields that cannot be decoded keep their bytes`, async () => {
      const lost: string[] = [];
      for (const [id, key] of FIELDS) {
        for (const major of [3, 4] as const) {
          for (const path of [[3], [4], [3, 4], [4, 3]] as const) {
            let bytes = tagged(major, [hidden(id, key)]);
            for (const id3v2Version of path) {
              bytes = await saveAs(backend, bytes, { id3v2Version }, (file) =>
                file.tag().setTitle(`As ${id3v2Version}`),
              );
            }
            if (!holds(bytes, wide("Old text", false))) {
              lost.push(`${id} of v2.${major} as ${path.join()}`);
            }
          }
        }
      }
      expect(lost).toStrictEqual([]);
    });

    it(`[${backend}] an edit and clearing replace such a comment, lyrics or named field`, async () => {
      const wrong: string[] = [];
      for (const [id, key] of FIELDS) {
        const source = tagged(4, [hidden(id, key), ["TIT2", "Title"]]);
        const old = wide("Old text", false);
        const edited = await saveAs(backend, source, {}, (file) =>
          file.setProperty(key, "New text"),
        );
        const shown = await read(backend, edited, (f) => [
          f.getProperty(key),
          f.getId3v2Frames(id).length,
        ]);
        expect(shown, id).toStrictEqual([["New text"], 1]);
        if (holds(edited, old)) wrong.push(`${id} after an edit`);
        const cleared = await clearWith(backend, source);
        if (holds(cleared, old)) wrong.push(`${id} after clearing`);
        const other = await saveAs(backend, source, {}, (file) =>
          file.setProperty(`${key}:other`, "New text"),
        );
        if (!holds(other, old)) wrong.push(`${id} after another's edit`);
      }
      expect(wrong).toStrictEqual([]);
    });

    it(`[${backend}] removing ID3v1 keeps an ID3v2 field that cannot be decoded`, async () => {
      const block = Buffer.alloc(128);
      block.write("TAGV1 title");
      block.write("A long comment that is cut her", 97);
      const old = wide("A long comment that is cut here", false);
      const frames: Frames = [
        ["COMM", described("COMM", wide("", true), old)[1]],
        ["TIT2", new Uint8Array(Buffer.concat([Buffer.from([1]), old]))],
      ];
      for (const frame of frames) {
        for (const major of [3, 4] as const) {
          const source = new Uint8Array(
            Buffer.concat([tagged(major, [frame]), block]),
          );
          const bytes = await saveAs(backend, source, { id3v1: "remove" });
          expect(holds(bytes, old), `${frame[0]} of v2.${major}`).toBe(true);
          expect(
            await read(backend, bytes, (f) => [f.tag().title, f.tag().comment]),
          ).toStrictEqual(["V1 title", "A long comment that is cut her"]);
        }
      }
    });

    it(`[${backend}] an edit keeps the language and the name of what it replaces`, async () => {
      const old = wide("Old text", false);
      for (const [id, key] of FIELDS.slice(0, 2)) {
        for (const [name, field] of [
          ["", key],
          ["My Note", `${key}:MY NOTE`],
        ]) {
          const bytes = await saveAs(
            backend,
            tagged(4, [described(id, wide(name, true), old)]),
            {},
            (file) => file.setProperty(field, "New"),
          );
          const [frame] = await read(backend, bytes, (f) =>
            f.getId3v2Frames(id).map(({ data }) => Buffer.from(data)),
          );
          expect(
            frame.toString("latin1", 1).replaceAll(/[\0ÿþ]/g, ""),
            field,
          ).toBe(`eng${name}New`);
        }
      }
    });

    it(`[${backend}] an edit keeps the language of the first comment, decoded or not`, async () => {
      const mine = described("COMM", wide("", true), wide("Hello", true));
      const theirs = described("COMM", wide("", true), wide("Hallo", false));
      Buffer.from(theirs[1].buffer).write("deu", 1);
      for (const [frames, language] of [
        [[mine, theirs], "eng"],
        [[theirs, mine], "deu"],
      ] as [Frames, string][]) {
        const bytes = await saveAs(backend, tagged(4, frames), {}, (file) =>
          file.setProperty("comment", "New"),
        );
        const languages = await read(backend, bytes, (f) =>
          f
            .getId3v2Frames("COMM")
            .map(({ data }) => Buffer.from(data).toString("latin1", 1, 4)),
        );
        expect(languages).toStrictEqual([language]);
      }
    });

    it(`[${backend}] an edit replaces such a field in a FLAC's ID3v2 tag too`, async () => {
      const flac = await readFile(FIXTURE_PATH.flac);
      for (const [id, key] of FIELDS) {
        const tag = tagged(4, [hidden(id, key)]);
        const size = 10 + ((tag[8] << 7) | tag[9]);
        const source = new Uint8Array(
          Buffer.concat([tag.subarray(0, size), flac]),
        );
        const bytes = await saveAs(backend, source, {}, (file) =>
          file.setProperty(key, "New text"),
        );
        expect(holds(bytes, wide("Old text", false)), id).toBe(false);
      }
    });

    it(`[${backend}] a description that cannot be decoded is read by its likely byte order`, async () => {
      const text = wide("The text", true);
      for (const [id, key] of FIELDS) {
        for (const swapped of [false, true]) {
          const description = wide("Größe", false);
          if (swapped) description.swap16();
          const bytes = await saveAs(
            backend,
            tagged(3, [described(id, description, text)]),
            { id3v2Version: 4 },
          );
          const name = id === "TXXX" ? "GRÖSSE" : `${key}:GRÖSSE`;
          const shown = await read(backend, bytes, (f) => f.properties());
          expect(
            Object.entries(shown).map(([k, v]) => [
              k.toUpperCase().replace("ß", "SS"),
              v,
            ]),
            `${id} ${swapped}`,
          ).toContainEqual([name, ["The text"]]);
        }
      }
    });

    it(`[${backend}] a frame that TagLib would shorten keeps its content in every version`, async () => {
      const utf16 = (value: string) => wide(value, true);
      const raw = (value: string) => wide(value, false);
      const bytes = (...parts: (string | number[] | Uint8Array)[]) =>
        new Uint8Array(
          Buffer.concat(
            parts.map((part) =>
              typeof part === "string"
                ? Buffer.from(part, "latin1")
                : Buffer.from(part),
            ),
          ),
        );
      const FRAMES: [string, string, Uint8Array][] = [
        ["text behind a NUL", "COMM", bytes([0], "eng\0One\0Two")],
        [
          "text behind a NUL in UTF-16",
          "USLT",
          bytes([1], "eng", utf16(""), END, utf16("One"), END, utf16("Two")),
        ],
        ["an unknown encoding", "COMM", bytes([7], "engOld text")],
        ["no end of the description", "WXXX", bytes([0], "http://x.y/z")],
        [
          "an address in UTF-16",
          "WXXX",
          bytes([1], utf16("Shop"), END, utf16("http://x.y/z")),
        ],
        [
          "names without a mark",
          "GEOB",
          bytes([1], "a/b\0", raw("f.bin"), END, raw("descr"), END, [1, 2, 3]),
        ],
        [
          "words without a mark",
          "SYLT",
          bytes(
            [1],
            "eng",
            [2, 1],
            raw("D"),
            END,
            raw("Hello"),
            END,
            [0, 0, 0, 1],
          ),
        ],
        [
          "a seller without a mark",
          "OWNE",
          bytes([1], "USD1.00\x0020200101", raw("Seller")),
        ],
        [
          "a long count of plays",
          "POPM",
          bytes("a@b.c\0", [200, 1, 2, 3, 4, 5, 6, 7, 8]),
        ],
        ["an address with text behind it", "WOAR", bytes("http://x.y\0More")],
      ];
      const lost: string[] = [];
      for (const [name, id, content] of FRAMES) {
        for (const major of [3, 4] as const) {
          for (const path of [[3], [4], [4, 3], [3, 4]] as const) {
            let saved = tagged(major, [[id, content]]);
            for (const id3v2Version of path) {
              saved = await saveAs(backend, saved, { id3v2Version }, (file) =>
                file.tag().setTitle(`As ${id3v2Version}`),
              );
            }
            if (!holds(saved, content)) {
              lost.push(`${name} (${id}) of v2.${major} as ${path.join()}`);
            }
          }
        }
      }
      expect(lost).toStrictEqual([]);
    });

    // TagLib leaves them out, so it has fewer frames than the file.
    it.each([
      ["COMM", ["\0eng\0One", "\0deu\0Two"]],
      ["USLT", ["\0eng\0One", "\0deu\0Two"]],
      ["WOAR", ["http://x.y/1", "http://x.y/2"]],
      ["TIT2", ["\0One", "\0Two"]],
      ["TPE1", ["\0One", "\0Two"]],
    ])(`[${backend}] an empty %s frame changes no other`, async (id, texts) => {
      const [one, two] = texts.map((text) => Buffer.from(text, "latin1"));
      const changed: unknown[] = [];
      for (const major of [3, 4] as const) {
        const source = tagged(major, [
          [id, new Uint8Array()],
          [id, one],
          ["PRIV", Buffer.from("a\0b")],
          [id, two],
        ]);
        using original = await taglibs[backend].open(source.slice());
        const before = original.properties();
        for (const id3v2Version of [3, 4] as const) {
          const saved = await saveAs(
            backend,
            source,
            { id3v2Version },
            (file) => file.setProperty("composer", "New"),
          );
          using file = await taglibs[backend].open(saved);
          const { composer: _composer, ...after } = file.properties();
          if (JSON.stringify(after) !== JSON.stringify(before)) {
            changed.push({ major, id3v2Version, before, after });
          }
        }
      }
      expect(changed).toStrictEqual([]);
    });

    // Each of these is shorter as TagLib writes it.
    const SHORTENED: [string, Uint8Array][] = [
      ["COMM", new Uint8Array(Buffer.from("\0engOne\0Two\0Three", "latin1"))],
      ["WXXX", new Uint8Array(Buffer.from("\0http://x.y/z", "latin1"))],
      [
        "OWNE",
        new Uint8Array(
          Buffer.concat([
            Buffer.from("\x01USD1.00\x0020200101", "latin1"),
            wide("Seller", false),
          ]),
        ),
      ],
    ];

    it(`[${backend}] a frame in one of two tags keeps its content in every version`, async () => {
      const OLDER: Record<string, string> = { COMM: "COM", WXXX: "WXX" };
      const versions = [2, 3, 4] as const;
      const lost: string[] = [];
      for (const [id, content] of SHORTENED) {
        for (const one of versions) {
          for (const two of versions) {
            for (const isFirst of [true, false]) {
              for (const id3v2Version of [3, 4] as const) {
                const name = (major: number) => (major === 2 ? OLDER[id] : id);
                if (name(isFirst ? one : two) === undefined) continue;
                const tagOf = (major: 2 | 3 | 4, has: boolean) => {
                  const tag = tagged(
                    major,
                    has ? [[name(major), content]] : [],
                  );
                  return Buffer.from(tag).subarray(0, 10 + tag[9]);
                };
                const first = tagOf(one, isFirst);
                const second = tagged(
                  two,
                  isFirst ? [] : [[name(two), content]],
                );
                const saved = await saveAs(
                  backend,
                  new Uint8Array(Buffer.concat([first, second])),
                  { id3v2Version },
                  (file) => file.tag().setTitle("New"),
                );
                if (!holds(saved, content)) {
                  lost.push(
                    `${id} of ${isFirst ? "the first" : "the second"} of v2.${one} and v2.${two} as ${id3v2Version}`,
                  );
                }
              }
            }
          }
        }
      }
      expect(lost).toStrictEqual([]);
    });

    it(`[${backend}] an ID3v2.2 picture keeps a description that cannot be decoded`, async () => {
      const picture = Buffer.concat([
        Buffer.from("\x01PNG\x03", "latin1"),
        wide("Front", false),
        END,
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
      ]);
      const saved = await saveAs(
        backend,
        tagged(2, [["PIC", new Uint8Array(picture)]]),
        {},
        (file) => file.tag().setTitle("New"),
      );
      const [shown] = await read(backend, saved, (f) => f.getPictures());
      expect(shown?.description).toBe("Front");
    });

    it(`[${backend}] a picture keeps a description that cannot be decoded`, async () => {
      const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
      const picture = Buffer.concat([
        Buffer.from("\x01image/png\0\x03", "latin1"),
        wide("Front", false),
        END,
        image,
      ]);
      let bytes = tagged(3, [["APIC", new Uint8Array(picture)]]);
      for (const id3v2Version of [4, 3] as const) {
        bytes = await saveAs(backend, bytes, { id3v2Version });
        const [shown] = await read(backend, bytes, (f) => f.getPictures());
        expect([shown?.description, [...(shown?.data ?? [])]]).toStrictEqual([
          "Front",
          [...image],
        ]);
      }
    });

    it(`[${backend}] a date without text leaves the year in its own frame`, async () => {
      for (const id of ["TDRC", "TYER"]) {
        const source = tagged(4, [
          [id, MARK_ONLY],
          ["TDRC", "1999"],
        ]);
        const bytes = await saveAs(backend, source, { id3v2Version: 3 });
        expect([
          holds(bytes, latin1("TYER")),
          holds(bytes, latin1("TXXX")),
          await read(backend, bytes, (f) => f.getProperty("date")),
        ]).toStrictEqual([true, false, ["1999"]]);
      }
    });
  }
});

/** One text frame of an ID3v2.4 tag; `\0` divides its values. */
function textFrame(id: string, text: string): Buffer {
  const content = Buffer.from(`\x03${text}`, "utf8");
  return Buffer.concat([
    Buffer.from(id, "latin1"),
    Buffer.from([0, 0, 0, content.length, 0, 0]),
    content,
  ]);
}

const custom = (name: string, text: string) =>
  textFrame("TXXX", `${name}\0${text}`);

/** Frames that show one property, in an order that a save must keep. */
const SHARED_PROPERTY: [string, Buffer[]][] = [
  ["a date", [textFrame("TDRC", "1999"), custom("DATE", "2003-05")]],
  ["a full date", [textFrame("TDRC", "2003-05-06"), custom("DATE", "1999")]],
  [
    "a date behind a custom one",
    [custom("DATE", "2003-05"), textFrame("TDRC", "1999-01")],
  ],
  [
    "a date in other letters",
    [textFrame("TDRC", "1999-01"), custom("Date", "2003")],
  ],
  [
    "an older year between",
    [
      textFrame("TDRC", "1999"),
      custom("DATE", "2003"),
      textFrame("TYER", "2001"),
    ],
  ],
  [
    "an original date",
    [textFrame("TDOR", "1999"), custom("ORIGINALDATE", "2003")],
  ],
  ["a producer", [textFrame("TIPL", "producer\0A"), custom("PRODUCER", "B")]],
  [
    "a producer behind a musician and a custom one",
    [
      textFrame("TMCL", "guitar\0G"),
      custom("PRODUCER", "B"),
      textFrame("TIPL", "producer\0A"),
    ],
  ],
  [
    "a performer",
    [textFrame("TMCL", "guitar\0A"), custom("PERFORMER:GUITAR", "B")],
  ],
  ["a genre", [textFrame("TCON", "Rock"), custom("GENRE", "Zz")]],
  [
    "genres in other letters",
    [textFrame("TCON", "Rock\0Qx\0Zq"), custom("Genre", "Zz")],
  ],
  [
    "genres behind a custom one",
    [custom("GENRE", "Zz"), textFrame("TCON", "Zq\0Qx")],
  ],
  ["a mood", [textFrame("TMOO", "A"), custom("MOOD", "B")]],
  ["a mood behind a custom one", [custom("mood", "B"), textFrame("TMOO", "A")]],
];

for (const backend of BACKENDS) {
  // TagLib writes what it converts for ID3v2.3 behind all other frames.
  describe(`[${backend}] an ID3v2.3 save keeps the order of the values of`, () => {
    it.each(SHARED_PROPERTY)("%s", async (_, frames) => {
      const tl = taglibs[backend];
      const body = Buffer.concat([textFrame("TIT2", "Old"), ...frames]);
      const tag = Buffer.concat([
        Buffer.from("ID3\x04\0\0\0\0", "latin1"),
        Buffer.from([body.length >> 7, body.length & 0x7f]),
        body,
      ]);
      const audio = await readFile("lib/taglib/tests/data/xing.mp3");
      const seen = (file: AudioFile) => {
        const { title: _title, ...others } = file.properties();
        return { ...others, year: file.tag().year };
      };
      using file = await tl.open(new Uint8Array(Buffer.concat([tag, audio])));
      const before = seen(file);
      file.save({ id3v2Version: 3 });
      using saved = await tl.open(file.getFileBuffer().slice());
      const afterSave = seen(saved);
      // The tag now has the version of the save, which takes another way.
      saved.setProperties({ ...saved.properties(), title: ["New"] });
      saved.save({ id3v2Version: 3 });
      using again = await tl.open(saved.getFileBuffer().slice());
      expect([afterSave, seen(file), again.properties().title]).toStrictEqual([
        before,
        before,
        ["New"],
      ]);
      const counts = Object.values(before).map((values) =>
        Array.isArray(values) ? values.length : 0,
      );
      expect(Math.max(...counts)).toBeGreaterThan(1);
    });
  });
}

for (const backend of BACKENDS) {
  describe(`[${backend}] an ID3v2.3 save beside a custom field in front`, () => {
    const audioOf = () => readFile("lib/taglib/tests/data/xing.mp3");
    const save = async (source: Uint8Array) => {
      using file = await taglibs[backend].open(source.slice());
      const before = file.properties();
      file.save({ id3v2Version: 3 });
      const bytes = file.getFileBuffer().slice();
      using saved = await taglibs[backend].open(bytes.slice());
      return { bytes, before, after: saved.properties() };
    };
    const tagged = async (...frames: Buffer[]) => {
      const body = Buffer.concat([
        textFrame("TIT2", "Old"),
        ...frames,
        textFrame("TPE1", "Artist"),
      ]);
      return new Uint8Array(
        Buffer.concat([
          Buffer.from("ID3\x04\0\0\0\0", "latin1"),
          Buffer.from([body.length >> 7, body.length & 0x7f]),
          body,
          await audioOf(),
        ]),
      );
    };
    /** The IDs and texts of the frames of an ID3v2.3 tag, in their order. */
    const framesOf = (data: Uint8Array): [string, string][] => {
      const bytes = Buffer.from(data);
      const found: [string, string][] = [];
      for (
        let at = 10;
        /^[A-Z0-9]{4}$/.test(bytes.toString("latin1", at, at + 4));
      ) {
        const size = bytes.readUInt32BE(at + 4);
        const content = bytes.subarray(at + 11, at + 10 + size);
        const text =
          bytes[at + 10] === 1
            ? content.toString("utf16le").replaceAll("\uFEFF", "")
            : content.toString("latin1");
        found.push([bytes.toString("latin1", at, at + 4), text]);
        at += 10 + size;
      }
      return found;
    };

    // Most programs read the standard frame only: it keeps showing its own value.
    it.each([
      ["DATE", "2003-05", "TDRC", "1999-01", "TYER", "1999"],
      ["DATE", "TBA", "TDRC", "1999-01", "TYER", "1999"],
      ["DATE", "", "TDRC", "1999-01", "TYER", "1999"],
      ["DATE", "2003-05", "TDRC", "TBA", "TYER", "2003"],
      ["ORIGINALDATE", "unknown", "TDOR", "1999-01", "TORY", "1999"],
      ["GENRE", "Zz", "TCON", "Zq\0Qx", "TCON", "Zq"],
      ["GENRE", "Zz", "TCON", "Rock\0Zq\0Qx", "TCON", "(17)Zq"],
      ["GENRE", "Zz\0Zqa", "TCON", "Zq\0Qx", "TCON", "Zq"],
      ["DATE", "TBA\x001999-05-02", "TDRC", "1999-01", "TYER", "1999"],
    ])(
      "%s=%s keeps the value of %s=%s in %s",
      async (name, value, id, text, saved, kept) => {
        const source = await tagged(custom(name, value), textFrame(id, text));
        const { bytes, before, after } = await save(source);
        const standard = framesOf(bytes).filter(([each]) => each === saved);
        expect([after, standard]).toStrictEqual([before, [[saved, kept]]]);
      },
    );

    it.each<[string, Buffer[], Record<string, string[]>]>([
      [
        "a genre that is no number",
        [custom("GENRE", "Zz\x00255"), textFrame("TCON", "(255)")],
        { genre: ["Zz", "255"] },
      ],
      [
        "a genre in parentheses",
        [custom("GENRE", "Zz\0Zq\0(17)"), textFrame("TCON", "(17)")],
        { genre: ["Zz", "Zq", "(17)", "Rock"] },
      ],
      [
        "a date that is no year",
        [custom("DATE", "2001\x001999-05\0TBA"), textFrame("TYER", "1999")],
        { date: ["2001", "1999-05", "TBA", "1999"] },
      ],
      [
        "a year in front",
        [
          textFrame("TYER", "1999"),
          custom("DATE", "1999-12-31\x001999-01-02\x001999-01"),
        ],
        { date: ["1999", "1999-12-31", "1999-01-02", "1999-01"] },
      ],
    ])("shows %s of another program as it is", async (_, frames, expected) => {
      const source = await tagged(...frames);
      source[3] = 3;
      using file = await taglibs[backend].open(source);
      const read = () => {
        const { title: _title, artist: _artist, ...others } = file.properties();
        return others;
      };
      const before = read();
      file.setProperty("title", "New");
      file.save();
      expect([before, read()]).toStrictEqual([expected, expected]);
    });

    it("writes the same bytes the next time", async () => {
      const first = await save(
        await tagged(
          textFrame("TCON", "Zq\0Qx"),
          textFrame("TDRC", "1999-01"),
          textFrame("TDOR", "1998-02"),
        ),
      );
      const second = await save(first.bytes);
      expect(framesOf(second.bytes).map(([id]) => id)).toStrictEqual([
        "TIT2",
        "TXXX",
        "TCON",
        "TXXX",
        "TYER",
        "TXXX",
        "TORY",
        "TPE1",
      ]);
      expect(Buffer.compare(second.bytes, first.bytes)).toBe(0);
    });
  });
}
