/**
 * @fileoverview A WAV or AIFF with several chunks of one kind. Some programs write an "id3 "
 * chunk and others an "ID3 " chunk, so a file can have both. TagLib reads the first of two
 * ID3v2 tags, and the last of two bext or iXML chunks; a save deleted the others. It deleted
 * iXML that is not UTF-8 as well (taglib-mfmy.164).
 */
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
function id3v2(fields: Record<string, string>): Buffer {
  const frames = Object.entries(fields).map(([id, value]) =>
    Buffer.concat([
      latin1(id),
      Buffer.from([0, 0, 0, value.length + 1, 0, 0, 3]),
      Buffer.from(value),
    ]),
  );
  const body = Buffer.concat(frames);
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
