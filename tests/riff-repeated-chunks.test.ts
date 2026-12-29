/**
 * @fileoverview A WAV or AIFF with several chunks of one kind. Some programs write an "id3 "
 * chunk and others an "ID3 " chunk, so a file can have both. TagLib reads the first of two
 * ID3v2 tags, and the last of two bext or iXML chunks; a save deleted the others. It deleted
 * iXML that is not UTF-8 as well (taglib-mfmy.164).
 */
import { deflateSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { clearTags, setBufferMode } from "../src/simple/index.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
const latin1 = (value: string) => Buffer.from(value, "latin1");
type Chunk = [name: string, body: Buffer];

function riff(isBig: boolean, chunks: Chunk[]): Uint8Array {
  const u32 = (value: number) => {
    const bytes = Buffer.alloc(4);
    if (isBig) bytes.writeUInt32BE(value);
    else bytes.writeUInt32LE(value);
    return bytes;
  };
  const body = Buffer.concat([
    latin1(isBig ? "AIFF" : "WAVE"),
    ...chunks.flatMap(([name, data]) => [
      latin1(name),
      u32(data.length),
      data,
      Buffer.alloc(data.length % 2),
    ]),
  ]);
  return new Uint8Array(
    Buffer.concat([latin1(isBig ? "FORM" : "RIFF"), u32(body.length), body]),
  );
}

/** The contents of the chunks with one of \a names, in the file's order. */
function bodiesOf(source: Uint8Array, ...names: string[]): Buffer[] {
  const file = Buffer.from(source);
  const isBig = file.toString("latin1", 0, 4) === "FORM";
  const found: Buffer[] = [];
  for (let at = 12; at + 8 <= file.length;) {
    const size = isBig ? file.readUInt32BE(at + 4) : file.readUInt32LE(at + 4);
    if (names.includes(file.toString("latin1", at, at + 4)))
      found.push(file.subarray(at + 8, at + 8 + size));
    at += 8 + size + (size % 2);
  }
  return found;
}

const AUDIO = Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 251));
const START = {
  wav: [
    ["fmt ", Buffer.from("0100010044ac000044ac000001000800", "hex")],
    ["data", AUDIO],
  ],
  aiff: [
    ["COMM", Buffer.from("000100000fa00008400eac44000000000000", "hex")],
    ["SSND", Buffer.concat([Buffer.alloc(8), AUDIO])],
  ],
} satisfies Record<string, Chunk[]>;
const FORMATS = ["wav", "aiff"] as const;
const file = (format: (typeof FORMATS)[number], ...chunks: Chunk[]) =>
  riff(format === "aiff", [...START[format], ...chunks]);

/** An ID3v2.4 tag of text frames. */
function id3v2(fields: Record<string, string>, rest = ""): Buffer {
  const frames = Object.entries(fields).map(([id, value]) =>
    Buffer.concat([
      latin1(id),
      Buffer.from([0, 0, 0, value.length + 1, 0, 0, 3]),
      Buffer.from(value),
    ]),
  );
  const body = Buffer.concat([...frames, latin1(rest)]);
  return Buffer.concat([
    latin1("ID3\x04\0\0"),
    Buffer.from([0, 0, body.length >> 7, body.length & 0x7f]),
    body,
  ]);
}
const FIRST = id3v2({ TIT2: "First" });
const SECOND = id3v2({ TIT2: "Second", TALB: "Album" });

const taglibs = {} as Record<Backend, TagLib>;
beforeAll(async () => {
  for (const forceWasmType of BACKENDS) {
    taglibs[forceWasmType] = await TagLib.initialize({ forceWasmType });
  }
});

describe.each(BACKENDS)("[%s] several chunks of one kind", (backend) => {
  async function edited(
    source: Uint8Array,
    edit: (file: AudioFile) => void = () => {},
  ): Promise<Uint8Array> {
    using open = await taglibs[backend].open(source.slice());
    edit(open);
    expect(open.save()).toBe(true);
    return open.getFileBuffer();
  }
  async function shown(source: Uint8Array) {
    using open = await taglibs[backend].open(source.slice());
    return open.properties();
  }
  const setArtist = (open: AudioFile) => open.setProperty("artist", "New");
  async function cleared(source: Uint8Array) {
    setBufferMode(backend === "emscripten");
    try {
      return await clearTags(source);
    } finally {
      setBufferMode(false);
    }
  }

  describe.each(FORMATS)("%s", (format) => {
    it.each([
      ["ID3 ", "ID3 "],
      ["id3 ", "ID3 "],
      ["ID3 ", "id3 "],
    ])("joins the tags of %j and %j at an edit", async (one, two) => {
      const source = file(format, [one, FIRST], [two, SECOND]);
      const both = { title: ["First"], album: ["Album"] };
      expect(await shown(source)).toStrictEqual(both);
      const saved = await edited(source, setArtist);
      expect(await shown(saved)).toStrictEqual({ ...both, artist: ["New"] });
      expect(bodiesOf(saved, "ID3 ", "id3 ")).toHaveLength(1);
      expect(bodiesOf(saved, "data", "SSND")).toStrictEqual([
        START[format][1][1],
      ]);
    });

    it("the frames of all tags unpack within one limit", async () => {
      const syncsafe = (n: number) =>
        Buffer.from([21, 14, 7, 0].map((shift) => (n >> shift) & 0x7f));
      const size = 60 * 1024 * 1024;
      const packed = [1, 2, 3, 4, 5].map((fill) => {
        const body = Buffer.concat([
          syncsafe(size),
          deflateSync(Buffer.alloc(size, fill).fill(`o${fill}\0`, 0, 3)),
        ]);
        return Buffer.concat([
          latin1("PRIV"),
          syncsafe(body.length),
          Buffer.from([0, 9]),
          body,
        ]);
      });
      const source = file(
        format,
        ["ID3 ", FIRST],
        ...packed.map((frame): Chunk => [
          "ID3 ",
          Buffer.concat([latin1("ID3\x04\0\0"), syncsafe(frame.length), frame]),
        ]),
      );
      const saved = Buffer.from(await edited(source, setArtist));
      expect([
        saved.length < source.length + 10_000,
        packed.map((frame) => saved.includes(frame)),
      ]).toStrictEqual([true, packed.map(() => true)]);
    });

    it("shows a tag behind an empty one", async () => {
      const source = file(format, ["ID3 ", id3v2({})], ["ID3 ", SECOND]);
      const saved = await edited(source, setArtist);
      expect(await shown(saved)).toStrictEqual({
        title: ["Second"],
        album: ["Album"],
        artist: ["New"],
      });
    });

    it("leaves the tags as they are without an edit", async () => {
      const source = file(format, ["id3 ", FIRST], ["ID3 ", SECOND]);
      expect(bodiesOf(await edited(source), "ID3 ", "id3 ")).toStrictEqual([
        FIRST,
        SECOND,
      ]);
    });

    it("keeps a second chunk that is no tag", async () => {
      const other = latin1("no tag at all");
      const source = file(format, ["ID3 ", FIRST], ["ID3 ", other]);
      const saved = await edited(source, setArtist);
      expect(await shown(saved)).toStrictEqual({
        title: ["First"],
        artist: ["New"],
      });
      expect(bodiesOf(saved, "ID3 ")[1]).toStrictEqual(other);
    });

    // What was not read of a chunk stays, but not what was: a removed field came back.
    it.each([
      ["a byte behind it", Buffer.concat([SECOND, Buffer.from([1])]), "\x01"],
      [
        "old bytes in its padding",
        id3v2({ TIT2: "Second", TALB: "Album" }, "\0\0\0\0\0old rest"),
        "old rest",
      ],
      [
        "a damaged last frame",
        id3v2(
          { TIT2: "Second", TALB: "Album" },
          "TCOM\x7f\x7f\x7f\x7f\0\0\x03lost",
        ),
        "lost",
      ],
      ["another tag behind it", Buffer.concat([SECOND, id3v2({ TCOM: "C" })])],
      [
        "a size that is more than it has",
        Buffer.concat([
          SECOND.subarray(0, 9),
          Buffer.from([SECOND[9] + 20]),
          SECOND.subarray(10),
        ]),
      ],
    ])(
      "removes a field of a second tag with %s",
      async (_, second, rest = "") => {
        const source = file(format, ["ID3 ", FIRST], ["id3 ", second]);
        expect(await shown(source)).toMatchObject({ album: ["Album"] });
        const removed = await edited(source, (f) => f.removeProperty("album"));
        expect(await shown(removed)).not.toHaveProperty("album");
        expect(Buffer.from(removed).includes(latin1(rest))).toBe(true);
        expect(Buffer.from(removed).includes(latin1("Album"))).toBe(false);
        expect(await shown(await cleared(source))).toStrictEqual({});
      },
    );

    it("joins two tags in one chunk", async () => {
      const source = file(format, ["ID3 ", Buffer.concat([FIRST, SECOND])]);
      const both = { title: ["First"], album: ["Album"] };
      expect(await shown(source)).toStrictEqual(both);
      const saved = await edited(source, setArtist);
      expect(await shown(saved)).toStrictEqual({ ...both, artist: ["New"] });
    });

    it("clears both tags", async () => {
      const source = file(format, ["id3 ", FIRST], ["ID3 ", SECOND]);
      const saved = await cleared(source);
      expect(bodiesOf(saved, "ID3 ", "id3 ")).toStrictEqual([]);
    });
  });

  const bext = (description: string) =>
    Buffer.concat([
      latin1(description),
      Buffer.alloc(602 - description.length),
    ]);
  const xml = (note: string) => latin1(`<BWFXML><NOTE>${note}</NOTE></BWFXML>`);
  const BROADCAST: [string, string, Buffer[]][] = [
    ["two bext chunks", "bext", [bext("One"), bext("Two")]],
    ["two iXML chunks", "iXML", [xml("One"), xml("Two")]],
    ["iXML that is not UTF-8", "iXML", [xml("Bj\xf6rk")]],
    [
      "iXML with a byte order mark",
      "iXML",
      [Buffer.concat([latin1("\xef\xbb\xbf"), xml("One")])],
    ],
  ];
  it.each(BROADCAST)("keeps %s", async (_, name, bodies) => {
    const source = file("wav", ...bodies.map((body): Chunk => [name, body]));
    const saved = await edited(source, setArtist);
    expect(bodiesOf(saved, name)).toStrictEqual(bodies);
    expect(bodiesOf(await cleared(source), name)).toStrictEqual([]);
  });

  // They were taken for lists of text, and deleted.
  it("keeps bext chunks whose text starts with INFO", async () => {
    const bodies = [bext("INFO a"), bext("INFO b")];
    const list = Buffer.concat([latin1("INFOINAM\x02\0\0\0T\0")]);
    const source = file("wav", ...bodies.map((body): Chunk => ["bext", body]), [
      "LIST",
      list,
    ]);
    for (const edit of [
      setArtist,
      (open: AudioFile) => open.setIxml("<BWFXML/>"),
    ]) {
      expect(bodiesOf(await edited(source, edit), "bext")).toStrictEqual(
        bodies,
      );
    }
  });

  it("finds every chunk behind audio of odd size without padding", async () => {
    // All of even size: behind the audio, no program finds what follows an odd one.
    const kinds: Record<string, (i: number) => Buffer> = {
      "ID3 ": (i) => id3v2({ [["TALB", "TCOM", "TPE2"][i]]: `Texts ${i}` }),
      bext: (i) => bext(`Text ${i}`),
      iXML: (i) => xml(`Text ${i}`),
      "cue ": (i) => Buffer.alloc(28, i + 1),
    };
    const names = Object.keys(kinds);
    const orders = names.flatMap((a) => [
      [a],
      ...names.flatMap((b) => [[a, b], ...names.map((c) => [a, b, c])]),
    ]);
    const wrong: string[] = [];
    for (const order of orders) {
      const chunks = order.map((name, i): Chunk => [name, kinds[name](i)]);
      const odd: Chunk = ["data", AUDIO.subarray(1)];
      const padded = Buffer.from(riff(false, [START.wav[0], odd, ...chunks]));
      const end = 12 + 8 + 16 + 8 + odd[1].length;
      const source = Buffer.concat([
        padded.subarray(0, end),
        padded.subarray(end + 1),
      ]);
      source.writeUInt32LE(source.length - 8, 4);
      const saved = await edited(source, setArtist);
      const kept = names
        .filter((name) => name !== "ID3 ")
        .every((name) => {
          const own = chunks.filter(([n]) => n === name).map(([, b]) => b);
          const now = bodiesOf(saved, name);
          return (
            now.length === own.length && own.every((b, i) => b.equals(now[i]))
          );
        });
      const [tag] = bodiesOf(saved, "ID3 ");
      const texts = order.flatMap((n, i) =>
        n === "ID3 " ? [`Texts ${i}`] : [],
      );
      const isRight =
        kept &&
        bodiesOf(saved, "data")[0].equals(odd[1]) &&
        bodiesOf(saved, "ID3 ").length === 1 &&
        ["New", ...texts].every((text) => tag.includes(text));
      if (!isRight) wrong.push(order.join("+"));
    }
    expect(wrong).toStrictEqual([]);
  });

  it("replaces and removes all broadcast chunks of a kind", async () => {
    const source = file(
      "wav",
      ["bext", bext("One")],
      ["bext", bext("Two")],
      ["iXML", xml("Bj\xf6rk")],
      ["iXML", xml("Two")],
    );
    const replaced = await edited(source, (open) => {
      open.setBextData(new Uint8Array(bext("New")));
      open.setIxml("<BWFXML/>");
    });
    expect(bodiesOf(replaced, "bext", "iXML")).toStrictEqual([
      bext("New"),
      latin1("<BWFXML/>"),
    ]);
    const removed = await edited(source, (open) => {
      open.setBextData(null);
      open.setIxml(null);
    });
    expect(bodiesOf(removed, "bext", "iXML")).toStrictEqual([]);
  });
});

/**
 * Which characters the INFO text of a WAV is in stands in a CSET chunk, or nowhere. TagLib
 * writes all text of a save as UTF-8, and a CSET that says so.
 */
describe.each(BACKENDS)("[%s] the character set of a WAV", (backend) => {
  const cset = (page: number): Chunk => {
    const body = Buffer.alloc(8);
    body.writeUInt16LE(page);
    // Its country, which no save has a reason to change.
    body.writeUInt16LE(7, 2);
    return ["CSET", body];
  };
  const UTF8 = Buffer.from("e9fd000000000000", "hex");
  const field = (name: string, value: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(value.length);
    return Buffer.concat([
      latin1(name),
      size,
      value,
      Buffer.alloc(value.length % 2),
    ]);
  };
  const wav = (artist: Buffer, ...more: Chunk[]) =>
    riff(false, [
      ["fmt ", Buffer.from("0100010044ac000044ac000001000800", "hex")],
      ["data", Buffer.alloc(4000, 1)],
      ["LIST", Buffer.concat([latin1("INFO"), field("IART", artist)])],
      ...more,
    ]);
  /** "Мир" as Windows-1251 has it. */
  const CYRILLIC = Buffer.from("cce8f0", "hex");
  const saved = async (
    source: Uint8Array,
    edit: (file: AudioFile) => unknown,
  ) => {
    using file = await taglibs[backend].open(source.slice());
    edit(file);
    expect(file.save()).toBe(true);
    const bytes = file.getFileBuffer();
    using again = await taglibs[backend].open(bytes);
    return {
      artist: again.getProperty("artist"),
      sets: bodiesOf(bytes, "CSET"),
      bytes: Buffer.from(bytes),
    };
  };
  const setAlbum = (file: AudioFile) => file.setProperty("album", "New");
  const setBext = (file: AudioFile) => file.setIxml("<BWFXML/>");

  it("is what the text is read and kept by", async () => {
    const source = wav(CYRILLIC, cset(1251));
    using file = await taglibs[backend].open(source.slice());
    expect(file.getProperty("artist")).toStrictEqual(["Мир"]);
    const other = await saved(source, setBext);
    expect([other.artist, other.sets]).toStrictEqual([
      ["Мир"],
      [cset(1251)[1]],
    ]);
    expect(other.bytes.includes(CYRILLIC)).toBe(true);
    const edited = await saved(source, setAlbum);
    expect([edited.artist, edited.sets]).toStrictEqual([["Мир"], [UTF8]]);
    expect(edited.bytes.includes(Buffer.from("Мир"))).toBe(true);
  });

  it("is stated as UTF-8 only where all text is that", async () => {
    const utf8 = wav(Buffer.from("Мир"));
    expect((await saved(utf8, setBext)).sets).toStrictEqual([]);
    expect((await saved(utf8, setAlbum)).sets).toStrictEqual([UTF8]);
    const latin = wav(latin1("Bj\xf6rk"));
    for (const edit of [setBext, setAlbum]) {
      const { artist, sets, bytes } = await saved(latin, edit);
      expect([artist, sets]).toStrictEqual([["Björk"], []]);
      expect(bytes.includes(latin1("Bj\xf6rk"))).toBe(true);
    }
  });

  it("stays as it is when it is none that is known", async () => {
    const source = wav(latin1("Bj\xf6rk"), cset(932));
    for (const edit of [setBext, setAlbum]) {
      const { artist, sets } = await saved(source, edit);
      expect([artist, sets]).toStrictEqual([["Björk"], [cset(932)[1]]]);
    }
  });
});

/** TagLib writes NAME, AUTH, "(c) " and ANNO anew in every save, each up to a NUL. */
describe.each(BACKENDS)("[%s] the text chunks of an AIFF", (backend) => {
  it("keep their bytes, which no edit concerns", async () => {
    const texts: Chunk[] = [
      ["NAME", latin1("Title\0hidden")],
      ["AUTH", latin1("Bj\x9ark")],
      ["(c) ", latin1("\0")],
      ["ANNO", Buffer.alloc(0)],
      ["ANNO", latin1("first note")],
      ["ANNO", latin1("second note")],
    ];
    const source = riff(true, [
      ["COMM", Buffer.from("0002000003e80010400eac44000000000000", "hex")],
      ["SSND", Buffer.alloc(4008, 1)],
      ...texts,
    ]);
    using file = await taglibs[backend].open(source.slice());
    file.setProperty("title", "New");
    expect(file.save()).toBe(true);
    const bytes = file.getFileBuffer();
    for (const name of new Set(texts.map(([each]) => each))) {
      expect(bodiesOf(bytes, name), name).toStrictEqual(bodiesOf(source, name));
    }
  });

  it("are not doubled where the audio in front of them lacks its padding", async () => {
    const unpadded = (isBig: boolean, chunks: Chunk[], odd: string) => {
      const bytes = Buffer.from(riff(isBig, chunks));
      const at = bytes.indexOf(odd, 12, "latin1");
      const size = isBig
        ? bytes.readUInt32BE(at + 4)
        : bytes.readUInt32LE(at + 4);
      const cut = Buffer.concat([
        bytes.subarray(0, at + 8 + size),
        bytes.subarray(at + 9 + size),
      ]);
      if (isBig) cut.writeUInt32BE(cut.length - 8, 4);
      else cut.writeUInt32LE(cut.length - 8, 4);
      return new Uint8Array(cut);
    };
    const notes: Chunk[] = [
      ["ANNO", latin1("one1")],
      ["ANNO", latin1("two2")],
    ];
    const sets: Chunk[] = [
      ["CSET", Buffer.from("e404000000000000", "hex")],
      ["CSET", Buffer.from("e304000000000000", "hex")],
    ];
    const audio = Buffer.alloc(4009, 1);
    const aiff = unpadded(
      true,
      [START.aiff[0], ["SSND", audio], ...notes],
      "SSND",
    );
    const wav = unpadded(
      false,
      [START.wav[0], ["data", audio], ...sets],
      "data",
    );
    const saved = [];
    for (const [source, name] of [
      [aiff, "ANNO"],
      [wav, "CSET"],
    ] as const) {
      using file = await taglibs[backend].open(source);
      file.setRating(0.8);
      expect(file.save()).toBe(true);
      saved.push(bodiesOf(file.getFileBuffer(), name));
    }
    expect(saved).toStrictEqual([
      notes.map(([, body]) => body),
      sets.map(([, body]) => body),
    ]);
  });
});
