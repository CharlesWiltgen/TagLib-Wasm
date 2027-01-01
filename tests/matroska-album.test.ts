/**
 * The level of Matroska tags: the title of an album is a TITLE at level 50, and that of a song one
 * at level 30 (RFC 9559, 5.1.8.1.1). FFmpeg goes by the name of the level alone, and mkvmerge
 * leaves out the number 50, as it is the default.
 *
 * album-mkvmerge.mka is a file that TagLib-Wasm tagged before it wrote the name, after mkvmerge 104.
 * Its first tag states level 30, and the second none.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { type AudioFile, TagLib } from "../src/taglib.ts";

const FOLDER = "tests/test-files/matroska";
const merged = await readFile(`${FOLDER}/album-mkvmerge.mka`);
const byFfmpeg = await readFile(`${FOLDER}/header-title-ffmpeg.mka`);
const recording = await readFile(`${FOLDER}/live-chrome.webm`);

/** An element with a size of eight bytes; \a id is in hex. */
function element(id: string, ...content: (string | Uint8Array)[]): Buffer {
  const body = Buffer.concat(content.map((each) => Buffer.from(each)));
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE((1n << 56n) | BigInt(body.length));
  return Buffer.concat([Buffer.from(id, "hex"), size, body]);
}
type Fields = Record<string, string>;
const level = (value: number) => element("68ca", Uint8Array.of(value));
const named = (name: string) => element("63ca", name);
const FOR_TRACK = element("63c5", Uint8Array.of(1));
const tagFor = (targets: Uint8Array[], fields: Fields) =>
  element(
    "7373",
    element("63c0", ...targets),
    ...Object.entries(fields).map(([name, value]) =>
      element("67c8", element("45a3", name), element("4487", value)),
    ),
  );
/** A recording by Chrome, which has no index and no tags, with these. */
const fileWith = (...tags: Uint8Array[]) =>
  Buffer.concat([recording, element("1254c367", ...tags)]);

/** \a file, a recording of audio, with a track that states to be video. */
function withVideo(file: Buffer): Buffer {
  const bytes = Buffer.from(file);
  const at = bytes.indexOf("838102", 0, "hex");
  expect(at).toBeGreaterThan(0);
  bytes[at + 2] = 1;
  return bytes;
}

interface Element {
  id: string;
  body: Buffer;
}
function* elementsOf(bytes: Buffer): Generator<Element> {
  for (let at = 0; at < bytes.length;) {
    const from = at + Math.clz32(bytes[at]) - 23;
    const body = from + Math.clz32(bytes[from]) - 23;
    const stated = BigInt(`0x${bytes.toString("hex", from, body)}`);
    const end =
      body + Number(stated & ((1n << BigInt(7 * (body - from))) - 1n));
    yield {
      id: bytes.toString("hex", at, from),
      body: bytes.subarray(body, end),
    };
    at = end;
  }
}
const inside = (parts: Iterable<Element>, id: string) =>
  [...parts]
    .filter((part) => part.id === id)
    .flatMap(({ body }) => [...elementsOf(body)]);

/** The tags in \a bytes, without TagLib: [level, its name, the fields]. */
function tagsIn(bytes: Uint8Array) {
  const file = Buffer.from(bytes);
  const isInIndex = (at: number) =>
    file.toString("hex", at - 3, at) === "53ab84";
  let at = file.lastIndexOf("1254c367", undefined, "hex");
  while (isInIndex(at)) at = file.lastIndexOf("1254c367", at - 1, "hex");
  const [tags] = elementsOf(file.subarray(at));
  return [...elementsOf(tags.body)]
    .filter(({ id }) => id === "7373")
    .map(({ body }) => {
      const targets = inside(elementsOf(body), "63c0");
      const text = (parts: Element[], id: string) =>
        parts.find((part) => part.id === id)?.body.toString();
      const fields = [...elementsOf(body)]
        .filter(({ id }) => id === "67c8")
        .map((field) => [...elementsOf(field.body)])
        .map((parts) => [text(parts, "45a3"), text(parts, "4487")]);
      return [
        targets.find(({ id }) => id === "68ca")?.body[0],
        text(targets, "63ca"),
        Object.fromEntries(fields) as Fields,
      ];
    });
}

const SONG = { TITLE: "Song", ARTIST: "Ann" };
const ALBUM = { TITLE: "Hits", ARTIST: "Band" };
const BOTH = {
  title: ["Song"],
  artist: ["Ann"],
  album: ["Hits"],
  albumArtist: ["Band"],
};

describe.each(["wasi", "emscripten"] as const)(
  "the album of a Matroska file: %s",
  (backend) => {
    const read = async (bytes: Uint8Array) => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      using file = await taglib.open(new Uint8Array(bytes));
      return file.properties();
    };
    const edited = async (
      bytes: Uint8Array,
      edit: (file: AudioFile) => void,
    ) => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      using file = await taglib.open(new Uint8Array(bytes));
      edit(file);
      expect(file.save()).toBe(true);
      const saved = file.getFileBuffer();
      expect(await read(saved)).toEqual(file.properties());
      return saved;
    };

    it("is still the album after mkvmerge", async () => {
      expect(await read(merged)).toMatchObject({
        ...BOTH,
        genre: ["Pop"],
        trackNumber: ["3"],
        totalTracks: ["12"],
        discNumber: ["1"],
        totalDiscs: ["2"],
      });
    });

    it("stays when the title and the artist are edited after mkvmerge", async () => {
      const saved = await edited(merged, (file) => {
        file.setProperty("title", "New");
        file.setProperty("artist", "Bob");
      });
      expect(await read(saved)).toMatchObject({
        ...BOTH,
        title: ["New"],
        artist: ["Bob"],
      });
      expect(tagsIn(saved).slice(0, 2)).toEqual([
        [50, "ALBUM", { ...ALBUM, PART_NUMBER: "1", TOTAL_PARTS: "2" }],
        [
          30,
          undefined,
          expect.objectContaining({
            TITLE: "New",
            ARTIST: "Bob",
            GENRE: "Pop",
          }),
        ],
      ]);
    });

    it("is written with the name of its level", async () => {
      const saved = await edited(recording, (file) => file.setProperties(BOTH));
      expect(tagsIn(saved)).toEqual(
        expect.arrayContaining([
          [50, "ALBUM", ALBUM],
          [30, undefined, SONG],
        ]),
      );
    });

    it("is written with the name of its level beside other tags", async () => {
      const saved = await edited(fileWith(tagFor([level(30)], SONG)), (file) =>
        file.setProperty("album", "Hits"),
      );
      expect(tagsIn(saved)).toEqual([
        [30, undefined, SONG],
        [50, "ALBUM", { TITLE: "Hits" }],
      ]);
    });

    it("is known by the name of its level alone", async () => {
      const file = fileWith(tagFor([named("ALBUM")], ALBUM));
      expect(await read(file)).toEqual({
        album: ["Hits"],
        albumArtist: ["Band"],
      });
      const saved = await edited(file, (each) =>
        each.setProperty("title", "Song"),
      );
      expect(tagsIn(saved)).toEqual([
        [50, "ALBUM", ALBUM],
        [30, undefined, { TITLE: "Song" }],
      ]);
    });

    it("does not hide a field that TagLib only shows for a song", async () => {
      const file = fileWith(
        tagFor([], { ...ALBUM, GENRE: "Pop" }),
        tagFor([level(30)], SONG),
      );
      expect(await read(file)).toEqual({ ...BOTH, genre: ["Pop"] });
      const saved = await edited(file, (each) =>
        each.setProperty("genre", "Rock"),
      );
      expect(tagsIn(saved)).toEqual([
        [50, "ALBUM", ALBUM],
        [undefined, undefined, { GENRE: "Rock" }],
        [30, undefined, SONG],
      ]);
    });

    it("gets the name of its level with an edit, where a song has the same fields", async () => {
      const file = fileWith(
        tagFor([level(50)], ALBUM),
        tagFor([level(30)], SONG),
      );
      const saved = await edited(file, (each) =>
        each.setProperty("title", "New"),
      );
      expect(tagsIn(saved)).toEqual([
        [50, "ALBUM", ALBUM],
        [30, undefined, { ...SONG, TITLE: "New" }],
      ]);
    });

    it("gets the name of its level with an edit, in a file without a title for the song", async () => {
      // As 3.0.3 left a file by FFmpeg, which has its title in the header.
      const file = fileWith(
        tagFor([], { ARTIST: "Ann", ENCODER: "Lavf" }),
        tagFor([level(50)], { PART_NUMBER: "1" }),
      );
      const saved = await edited(file, (each) =>
        each.setProperty("album", "Hits"),
      );
      expect(tagsIn(saved)).toEqual([
        [undefined, undefined, { ARTIST: "Ann", ENCODER: "Lavf" }],
        [50, "ALBUM", { PART_NUMBER: "1", TITLE: "Hits" }],
      ]);
    });

    it.each<[string, string]>([
      ["album", "TITLE"],
      ["albumArtist", "ARTIST"],
    ])(
      "gets the name of its level in a file with video too, with an edit of %s",
      async (key, name) => {
        // FFmpeg makes a track for video of the cover of an MP3.
        const file = withVideo(
          fileWith(tagFor([level(50)], { PART_NUMBER: "1" })),
        );
        const saved = await edited(file, (each) =>
          each.setProperty(key, "New"),
        );
        expect(tagsIn(saved)).toEqual([
          [50, "ALBUM", { PART_NUMBER: "1", [name]: "New" }],
        ]);
      },
    );

    it("is no reason to part two values in a tag for a movie", async () => {
      const file = fileWith(
        tagFor([named("MOVIE")], { TITLE: "Film", ARTIST: "Ann" }),
      );
      const saved = await edited(file, (each) =>
        each.setProperties({ title: ["Film", "Alt"], artist: ["Zed", "Ann"] }),
      );
      expect(tagsIn(saved).map(([number, name]) => [number, name])).toEqual([
        [undefined, "MOVIE"],
      ]);
      expect(await read(saved)).toEqual({
        title: ["Film", "Alt"],
        artist: ["Zed", "Ann"],
      });
    });

    it("does not take in an artist that changes places", async () => {
      const file = fileWith(
        tagFor([], { ARTIST: "Ann" }),
        tagFor([level(30)], { ARTIST: "Bob" }),
        tagFor([named("ALBUM")], { TITLE: "Hits", GENRE: "Pop" }),
      );
      const saved = await edited(file, (each) =>
        each.setProperties({ artist: ["Bob", "Ann"] }),
      );
      expect(await read(saved)).toEqual({
        album: ["Hits"],
        artist: ["Bob", "Ann"],
        genre: ["Pop"],
      });
    });

    // Files as 3.0.3 left them: it put a further value at the level of a song.
    it.each<[string, Fields, Fields, Record<string, string[]>]>([
      [
        "artists change places",
        { ARTIST: "Ann", ENCODER: "Lavf" },
        { ARTIST: "Bob" },
        { artist: ["Bob", "Ann"] },
      ],
      [
        "the encoder goes",
        { ARTIST: "Ann", ENCODER: "Lavf" },
        { ARTIST: "Bob" },
        { encodedBy: [] },
      ],
      [
        "the album goes",
        { ARTIST: "Ann", ALBUM: "Hits" },
        { ARTIST: "Bob" },
        { album: [] },
      ],
      [
        "the album goes from beside two titles",
        { TITLE: "A", ALBUM: "Hits", DATE_RELEASED: "2020" },
        { TITLE: "B" },
        { album: [] },
      ],
    ])("is not made of a song when %s", async (_, first, second, edit) => {
      const file = fileWith(tagFor([], first), tagFor([level(30)], second));
      const before = await read(file);
      const { album: _album, encodedBy: _encodedBy, ...others } = before;
      const saved = await edited(file, (each) => each.setProperties(edit));
      const after = await read(saved);
      expect(after).toMatchObject({
        ...others,
        ...("artist" in edit ? edit : {}),
      });
      expect(after).not.toHaveProperty("albumArtist");
      if ("album" in edit) expect(after).not.toHaveProperty("album");
    });

    // Those from here on hold without the fix as well: it must not reach too far.
    it("is not taken from a tag that shares only the artist", async () => {
      // By mkvpropedit, and then with a second artist by 3.0.3.
      const file = fileWith(
        tagFor([], SONG),
        tagFor([level(30)], { ARTIST: "Bob" }),
      );
      expect(await read(file)).toEqual({
        title: ["Song"],
        artist: ["Ann", "Bob"],
      });
    });

    it.each([
      [
        "FFmpeg, with an album",
        [tagFor([], { ALBUM: "Hits", ARTIST: "Ann" })],
        { artist: ["Ann", "Bob"] },
      ],
      [
        "FFmpeg, without one",
        [tagFor([], { ARTIST: "Ann", ENCODER: "Lavf" })],
        { artist: ["Ann", "Bob"] },
      ],
      [
        "one track",
        [tagFor([FOR_TRACK], { ARTIST: "Ann" })],
        { artist: ["Bob"] },
      ],
    ])("is not taken from a tag by %s", async (_, tags, expected) => {
      const file = fileWith(...tags, tagFor([level(30)], { ARTIST: "Bob" }));
      expect(await read(file)).toMatchObject(expected);
      expect(await read(file)).not.toHaveProperty("albumArtist");
    });

    it("is not taken from an artist, once there is a second one", async () => {
      const saved = await edited(byFfmpeg, (file) =>
        file.setProperties({ artist: ["Ann", "Bob"] }),
      );
      const properties = await read(saved);
      expect(properties).toMatchObject({ artist: ["Ann", "Bob"] });
      expect(properties).not.toHaveProperty("albumArtist");
      // Both in the tag of the first.
      expect(
        tagsIn(saved).filter(([, , fields]) => "ARTIST" in (fields as Fields)),
      ).toHaveLength(1);
    });

    it("is not the title of a movie without a number", async () => {
      const file = fileWith(tagFor([named("MOVIE")], { TITLE: "Film" }));
      expect(await read(file)).toEqual({ title: ["Film"] });
    });

    it("is the title of a movie where a part of it has its own", async () => {
      const file = fileWith(
        tagFor([named("MOVIE")], { TITLE: "Film" }),
        tagFor([level(30)], { TITLE: "Theme" }),
      );
      expect(await read(file)).toEqual({ album: ["Film"], title: ["Theme"] });
    });

    it("leaves the level of a movie as it is", async () => {
      const file = withVideo(fileWith(tagFor([level(50)], { TITLE: "Film" })));
      const saved = await edited(file, (each) =>
        each.setProperty("genre", "Drama"),
      );
      expect(tagsIn(saved)).toEqual([
        [50, undefined, { TITLE: "Film" }],
        [30, undefined, { GENRE: "Drama" }],
      ]);
    });

    it.each([
      ["mkvmerge", merged],
      ["FFmpeg", byFfmpeg],
    ])("stays as it is without an edit: %s", async (_, bytes) => {
      const saved = await edited(bytes, (file) =>
        file.setProperties(file.properties()),
      );
      expect(tagsIn(saved)).toEqual(tagsIn(bytes));
    });
  },
);
