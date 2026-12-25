/**
 * @fileoverview The INFO list of a WAV: text that TagLib does not read. It reads UTF-8 only,
 * while many Windows programs write Latin-1; of two fields with one name it keeps the last;
 * and it stops at a field with a wrong size. A save wrote what was read, so any edit deleted
 * the rest (taglib-mfmy.163).
 */
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { clearTags, setBufferMode } from "../src/simple/index.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
const latin1 = (value: string) => Buffer.from(value, "latin1");
const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
/** A chunk, or a field of a list, which states \a stated bytes, or what it has. */
const chunk = (name: string, body: Buffer, stated = body.length) =>
  Buffer.concat([
    latin1(name),
    u32(stated),
    body,
    Buffer.alloc(body.length % 2),
  ]);
const field = (name: string, text: string, stated?: number) =>
  chunk(name, latin1(`${text}\0`), stated);
const AUDIO = Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 251));
const FORMAT = chunk(
  "fmt ",
  Buffer.from("0100010044ac000044ac000001000800", "hex"),
);

function wav(...lists: Buffer[][]): Uint8Array {
  const body = Buffer.concat([
    latin1("WAVE"),
    FORMAT,
    chunk("data", AUDIO),
    ...lists.map((fields) =>
      chunk("LIST", Buffer.concat([latin1("INFO"), ...fields])),
    ),
  ]);
  return new Uint8Array(
    Buffer.concat([latin1("RIFF"), u32(body.length), body]),
  );
}

/** What the INFO lists of \a bytes hold, behind "INFO". */
function listsOf(bytes: Uint8Array): Buffer[] {
  const file = Buffer.from(bytes);
  const lists: Buffer[] = [];
  for (let at = 12; at + 8 <= file.length;) {
    const size = file.readUInt32LE(at + 4);
    const body = file.subarray(at + 8, at + 8 + size);
    if (file.toString("latin1", at, at + 4) === "LIST")
      lists.push(body.subarray(4));
    at += 8 + size + (size % 2);
  }
  return lists;
}

const taglibs = {} as Record<Backend, TagLib>;
beforeAll(async () => {
  for (const forceWasmType of BACKENDS) {
    taglibs[forceWasmType] = await TagLib.initialize({ forceWasmType });
  }
});

describe.each(BACKENDS)("[%s] the INFO list of a WAV", (backend) => {
  async function edited(
    source: Uint8Array,
    edit: (file: AudioFile) => void,
  ): Promise<Uint8Array> {
    using file = await taglibs[backend].open(source.slice());
    edit(file);
    expect(file.save()).toBe(true);
    return file.getFileBuffer();
  }
  async function shown(source: Uint8Array) {
    using file = await taglibs[backend].open(source.slice());
    return file.properties();
  }
  const setAlbum = (file: AudioFile) => file.setProperty("album", "New");
  const ALBUM = field("IPRD", "New");

  it("shows Latin-1 text, and keeps its bytes at an edit of another field", async () => {
    const fields = [field("IART", "Bj\xf6rk"), field("ICMT", "x")];
    const source = wav(fields);
    expect(await shown(source)).toStrictEqual({
      artist: ["Björk"],
      comment: ["x"],
    });
    const saved = await edited(source, setAlbum);
    expect(listsOf(saved)).toStrictEqual([Buffer.concat([...fields, ALBUM])]);
    expect(await shown(saved)).toStrictEqual({
      artist: ["Björk"],
      comment: ["x"],
      album: ["New"],
    });
  });

  it("reads UTF-8 as before", async () => {
    const source = wav([chunk("IART", Buffer.from("Björk 日本\0"))]);
    expect(await shown(source)).toStrictEqual({ artist: ["Björk 日本"] });
  });

  it("writes an edited field as UTF-8, once", async () => {
    const source = wav([
      field("IART", "Bj\xf6rk"),
      field("INAM", "Song"),
      field("IART", "\xc9mile"),
    ]);
    const saved = await edited(source, (f) => f.setProperty("artist", "Zoë"));
    expect(listsOf(saved)).toStrictEqual([
      Buffer.concat([
        chunk("IART", Buffer.from("Zoë\0")),
        field("INAM", "Song"),
      ]),
    ]);
  });

  it.each([
    ["the first of two values", [field("IART", "One"), field("IART", "Two")]],
    [
      "a field with a wrong size, and what is behind it",
      [
        field("INAM", "Song"),
        field("IART", "Artist", 0x7fffff),
        field("ICMT", "Comment"),
      ],
    ],
    [
      "a field whose name is no text",
      [field("I\x01AB", "Thing"), field("ICMT", "Comment")],
    ],
    [
      "text behind a NUL",
      [chunk("ICMT", latin1("\0hidden")), field("INAM", "Song")],
    ],
  ])("keeps %s", async (_, fields) => {
    const saved = await edited(wav(fields), setAlbum);
    const [list] = listsOf(saved);
    for (const each of fields) expect(list.includes(each)).toBe(true);
    expect((await shown(saved)).album).toStrictEqual(["New"]);
    // Nothing else is written a second time.
    const again = await edited(saved, (f) => f.setProperty("album", "Two"));
    expect(listsOf(again)).toStrictEqual([
      Buffer.concat([
        list.subarray(0, list.indexOf(ALBUM)),
        field("IPRD", "Two"),
        list.subarray(list.indexOf(ALBUM) + ALBUM.length),
      ]),
    ]);
  });

  it("reads what is behind a field without its padding byte", async () => {
    const source = wav([
      Buffer.concat([latin1("IART"), u32(5), latin1("Alice")]),
      field("ICMT", "Comment"),
    ]);
    const both = { artist: ["Alice"], comment: ["Comment"] };
    expect(await shown(source)).toStrictEqual(both);
    const saved = await edited(source, setAlbum);
    expect(await shown(saved)).toStrictEqual({ ...both, album: ["New"] });
    expect(listsOf(saved)).toStrictEqual([
      Buffer.concat([
        chunk("IART", latin1("Alice")),
        field("ICMT", "Comment"),
        ALBUM,
      ]),
    ]);
  });

  it("joins a second list, whose fields count as older", async () => {
    const source = wav(
      [field("IART", "First")],
      [field("IART", "Second"), field("ICMT", "Comment")],
    );
    expect(await shown(source)).toStrictEqual({
      artist: ["First"],
      comment: ["Comment"],
    });
    const saved = await edited(source, setAlbum);
    expect(await shown(saved)).toStrictEqual({
      artist: ["First"],
      comment: ["Comment"],
      album: ["New"],
    });
    expect(Buffer.from(saved).includes("Second")).toBe(true);
  });

  it("removes a field and keeps what it cannot read", async () => {
    const damaged = field("IART", "Artist", 0x7fffff);
    const saved = await edited(wav([field("INAM", "Song"), damaged]), (f) =>
      f.setProperties({ title: [] }),
    );
    expect(listsOf(saved)).toStrictEqual([damaged]);
  });

  it("keeps the byte behind an odd field when it is no padding", async () => {
    const cut = Buffer.concat([
      latin1("ICMT"),
      u32(100),
      latin1("cut comment!"),
    ]);
    const odd = Buffer.concat([latin1("IART"), u32(5), latin1("Alice")]);
    const saved = await edited(wav([odd, cut]), setAlbum);
    const kept = Buffer.concat(listsOf(saved));
    expect(kept.toString("latin1").replace(ALBUM.toString("latin1"), "")).toBe(
      Buffer.concat([odd, cut]).toString("latin1"),
    );
  });

  it("does not join what cannot be read in two lists", async () => {
    const cut = (name: string, size: number, text: string) =>
      Buffer.concat([latin1(name), u32(size), latin1(text)]);
    const first = cut("ICMT", 30, "cut comment!");
    const second = cut("IGNR", 24, "genre cut in the mid");
    const source = wav(
      [field("INAM", "T1"), first],
      [field("IART", "A"), field("IGNR", "Rock"), second],
    );
    const before = await shown(source);
    const saved = await edited(source, setAlbum);
    expect(await shown(saved)).toStrictEqual({ ...before, album: ["New"] });
    for (const each of [first, second])
      expect(Buffer.from(saved).includes(each)).toBe(true);
  });

  it("replaces a field that shows nothing when its value is set", async () => {
    const source = wav([chunk("IART", latin1("\0hidden")), field("INAM", "T")]);
    const saved = await edited(source, (f) => f.setProperty("artist", "New"));
    expect(listsOf(saved)).toStrictEqual([
      Buffer.concat([field("IART", "New"), field("INAM", "T")]),
    ]);
  });

  it("saves many long fields of one name in a short time", async () => {
    const fields = Array.from({ length: 20_000 }, () => field("IART", "A"));
    const source = wav([...fields, field("IART", "B".repeat(1_000_000))]);
    const start = performance.now();
    await edited(source, setAlbum);
    // It took 16 s. A busy machine needs less than 1.
    expect(performance.now() - start).toBeLessThan(5000);
  });

  // As in an ID3v2 tag, a field that the library has no name for stays.
  it("is gone when the tags are cleared, but for fields of other programs", async () => {
    setBufferMode(backend === "emscripten");
    try {
      const others = [field("I\x01AB", "Thing"), field("IKEY", "A keyword")];
      const source = wav([
        field("IART", "Bj\xf6rk"),
        field("IART", "Two"),
        field("ICOP", "\0hidden"),
        ...others,
        field("ICMT", "Comment", 0x7fffff),
      ]);
      expect(listsOf(await clearTags(source))).toStrictEqual([
        Buffer.concat(others),
      ]);
    } finally {
      setBufferMode(false);
    }
  });
});
