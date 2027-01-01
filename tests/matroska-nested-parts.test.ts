/**
 * What a Matroska file holds beside the fields that TagLib reads: chapters and tags inside
 * others, language tags such as de-CH, a chapter that is switched off. mkvmerge wrote the file
 * nested-tags-chapters.mka, with these.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { expectThrows } from "./_assert-helpers.ts";
import type { AudioFile } from "../src/taglib.ts";

const FILE = "tests/test-files/matroska/nested-tags-chapters.mka";
/** Two tags for the track: the first with a title, the second with an artist. */
const SPLIT_FILE = "tests/test-files/matroska/split-tags.mka";
const SEGMENT = 0x18538067;
const SEEK_HEAD = 0x114d9b74;
const CHAPTERS = 0x1043a770;
const TAGS = 0x1254c367;
const CLUSTER = 0x1f43b675;
const TAG = 0x7373;
const SIMPLE_TAG = 0x67c8;
const VOID = 0xec;
const HOLDING = new Set([TAGS, TAG, 0x63c0, SIMPLE_TAG]);
const NAME = 0x45a3;
const TEXT = 0x4487;

type Element = { id: number; whole: Uint8Array; body: Uint8Array };

function elements(bytes: Uint8Array): Element[] {
  const found: Element[] = [];
  for (let at = 0; at < bytes.length;) {
    const idWidth = Math.clz32(bytes[at]) - 23;
    const id = bytes
      .subarray(at, at + idWidth)
      .reduce((n, b) => n * 256 + b, 0);
    const first = bytes[at + idWidth];
    const sizeWidth = Math.clz32(first) - 23;
    const body = at + idWidth + sizeWidth;
    const size = bytes
      .subarray(at + idWidth + 1, body)
      .reduce((n, b) => n * 256 + b, first & (0xff >> sizeWidth));
    found.push({
      id,
      whole: bytes.subarray(at, body + size),
      body: bytes.subarray(body, body + size),
    });
    at = body + size;
  }
  return found;
}

function parts(file: Uint8Array, id: number): Element[] {
  const segment = elements(file).find((part) => part.id === SEGMENT);
  return elements(segment!.body).filter((part) => part.id === id);
}

type Field = { name?: string; text?: string; other: string[]; inner: Field[] };

const inHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function field(simple: Element): Field {
  const read: Field = { other: [], inner: [] };
  for (const { id, body, whole } of elements(simple.body)) {
    if (id === NAME) read.name = Buffer.from(body).toString();
    else if (id === TEXT) read.text = Buffer.from(body).toString();
    else if (id === SIMPLE_TAG) read.inner.push(field({ id, body, whole }));
    else read.other.push(inHex(whole));
  }
  return read;
}

/** The tags of \a file, each with its targets and fields. */
function tags(file: Uint8Array): { targets: string[]; fields: Field[] }[] {
  return parts(file, TAGS)
    .flatMap((part) => elements(part.body))
    .filter(({ id }) => id === TAG)
    .map((tag) => {
      const inside = elements(tag.body);
      return {
        targets: inside
          .filter(({ id }) => id !== SIMPLE_TAG)
          .map(({ whole }) => inHex(whole)),
        fields: inside.filter(({ id }) => id === SIMPLE_TAG).map(field),
      };
    });
}

/** How many elements \a bytes hold on all levels, as a check that all of them can be read. */
function count(bytes: Uint8Array): number {
  return elements(bytes)
    .filter(({ id }) => id !== VOID)
    .reduce(
      (n, { id, body }) => n + 1 + (HOLDING.has(id) ? count(body) : 0),
      0,
    );
}

const source = new Uint8Array(await readFile(FILE));

/** An element with \a id around \a inside, which is text or the bytes of others. */
function element(id: number, ...inside: (string | Uint8Array)[]): Uint8Array {
  const body = Buffer.concat(inside.map((each) => Buffer.from(each)));
  const width = body.length < 127 ? 1 : 2;
  const size = Buffer.alloc(width);
  size.writeUIntBE(body.length + 2 ** (7 * width), 0, width);
  const wide = Buffer.from(id.toString(16).padStart(8, "0"), "hex");
  return Buffer.concat([
    wide.subarray(wide.findIndex((b) => b > 0)),
    size,
    body,
  ]);
}

const simpleTag = (name: string, ...inside: (string | Uint8Array)[]) =>
  element(
    SIMPLE_TAG,
    element(NAME, name),
    ...inside.map((each) =>
      typeof each === "string" ? element(TEXT, each) : each,
    ),
  );

/** A tag for a track (30) or an album (50). */
const tagFor = (level: number, ...inside: Uint8Array[]) =>
  element(
    TAG,
    element(0x63c0, element(0x68ca, new Uint8Array([level]))),
    ...inside,
  );

/** The source with \a instead in place of its tags, and with an empty place for the rest. */
function sourceHolding(...instead: Uint8Array[]): Uint8Array {
  const bytes = source.slice();
  const [{ whole }] = parts(bytes, TAGS);
  const held = Buffer.concat(instead);
  const left = whole.length - held.length - 9;
  whole.fill(0);
  whole.set(held);
  whole.set([VOID, 1, 0, 0, 0, 0, 0, left >> 8, left & 0xff], held.length);
  return bytes;
}

/** The source with \a tags in place of its own. */
const sourceWith = (...tags: Uint8Array[]) =>
  sourceHolding(element(TAGS, ...tags));

function withoutIndex(bytes: Uint8Array): Uint8Array {
  const [index] = parts(bytes, SEEK_HEAD);
  index.whole.set([VOID, 1, 0, 0, 0, 0, 0, 0, index.whole.length - 9]);
  return bytes;
}

describe("the parts of a Matroska file that TagLib does not read", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const edited = async (
      edit: (file: AudioFile) => void,
      original: Uint8Array = source,
    ) => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      using file = await taglib.open(original.slice());
      edit(file);
      expect(file.save()).toBe(true);
      const bytes = file.getFileBuffer().slice();
      expect(
        parts(bytes, CLUSTER).map(({ whole }) => inHex(whole)),
      ).toStrictEqual(parts(source, CLUSTER).map(({ whole }) => inHex(whole)));
      return bytes;
    };
    const shown = async (bytes: Uint8Array, key: string) => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      using file = await taglib.open(bytes);
      return file.properties()[key as "title"];
    };
    const hasWhole = (bytes: Uint8Array, id: number) =>
      parts(bytes, id).map((p) => inHex(p.whole));

    it(`[${backend}] an edit changes that field alone`, async () => {
      const bytes = await edited((file) => file.setProperty("genre", "Jazz"));
      // mkvmerge left out the number of the album's level, 50, which an edit states.
      const expected = tags(source).map((tag) => ({
        ...tag,
        targets: tag.targets.map((each) =>
          each === "63c08863ca85414c42554d"
            ? "63c08c68ca813263ca85414c42554d"
            : each,
        ),
      }));
      const [added] = tags(bytes).flatMap(({ fields }) =>
        fields.filter(({ name }) => name === "GENRE"),
      );
      expect(added.text).toBe("Jazz");
      expect([
        hasWhole(bytes, CHAPTERS),
        tags(bytes)
          .map(({ targets, fields }) => ({
            targets,
            fields: fields.filter((each) => each.name !== "GENRE"),
          }))
          .filter(({ fields }) => fields.length > 0),
        await shown(bytes, "genre"),
      ]).toStrictEqual([hasWhole(source, CHAPTERS), expected, ["Jazz"]]);
    });

    it(`[${backend}] a picture leaves chapters and tags as they are`, async () => {
      const bytes = await edited((file) =>
        file.addPicture({
          type: "FrontCover",
          mimeType: "image/png",
          data: new Uint8Array(64).fill(7),
        }),
      );
      expect([hasWhole(bytes, CHAPTERS), hasWhole(bytes, TAGS)]).toStrictEqual([
        hasWhole(source, CHAPTERS),
        hasWhole(source, TAGS),
      ]);
    });

    it(`[${backend}] a value takes along what belongs to it`, async () => {
      const artists = async (values: string[]) => {
        const bytes = await edited((file) =>
          file.setProperties({ artist: values }),
        );
        expect(await shown(bytes, "artist")).toStrictEqual(values);
        return tags(bytes).flatMap(({ fields }) =>
          fields
            .filter(({ name }) => name === "ARTIST")
            .map(({ text, inner }) => [
              text,
              ...inner.map((each) => `${each.name}=${each.text}`),
            ]),
        );
      };
      const john = [
        "John Smith",
        "SORT_WITH=Smith, John",
        "INSTRUMENTS=guitar",
      ];
      const ann = ["Ann Lee", "INSTRUMENTS=drums"];
      expect([
        await artists(["Ann Lee", "John Smith"]),
        await artists(["Ann Lee"]),
        await artists(["John Smith", "Ann Lee", "New"]),
        await artists(["New", "John Smith"]),
        await artists(["New", "John Smith", "Ann Lee"]),
        await artists(["Ann Lee", "New", "John Smith"]),
        // Another name, so the old one to sort by no longer fits.
        await artists(["Jon Smith", "Ann Lee"]),
      ]).toStrictEqual([
        [ann, john],
        [ann],
        [john, ann, ["New"]],
        [["New"], john],
        [["New"], john, ann],
        [ann, ["New"], john],
        [["Jon Smith", "INSTRUMENTS=guitar"], ann],
      ]);
    });

    it(`[${backend}] a field without a value of its own goes when all is cleared`, async () => {
      const names = (bytes: Uint8Array) =>
        tags(bytes).flatMap(({ fields }) => fields.map(({ name }) => name));
      const without = async (...keys: string[]) =>
        names(
          await edited((file) =>
            file.setProperties(
              Object.fromEntries(keys.map((key) => [key, []])),
            ),
          ),
        );
      const all = names(source);
      expect([
        await without("artist"),
        await without("artist", "title", "album"),
      ]).toStrictEqual([
        all.filter((name) => name !== "ARTIST"),
        // What mkvmerge states of the track is no text about the music.
        all.filter((name) => !["ARTIST", "TITLE", "ORIGINAL"].includes(name!)),
      ]);
    });

    it(`[${backend}] a further value comes behind those in a later tag`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      using file = await taglib.open(
        new Uint8Array(await readFile(SPLIT_FILE)),
      );
      // The new field for the label is LABEL_CODE, not LABEL as in the file.
      const values = { artist: ["Ann", "Bob"], label: ["Sun", "Stax"] };
      file.setProperties(values);
      expect(file.save()).toBe(true);
      const { artist, label } = file.properties();
      expect({ artist, label }).toStrictEqual(values);
    });

    it(`[${backend}] a field without a value goes from a tag of its own too`, async () => {
      const original = simpleTag(
        "ORIGINAL",
        simpleTag("TITLE", "Old"),
        simpleTag("ARTIST", "Someone"),
      );
      const cleared = async (...inFile: Uint8Array[]) => {
        const bytes = await edited(
          (file) => file.setProperties({ title: [], album: [] }),
          sourceWith(...inFile),
        );
        return tags(bytes).flatMap(({ fields }) => fields.map((f) => f.name));
      };
      expect([
        await cleared(
          tagFor(30, simpleTag("TITLE", "T")),
          tagFor(50, original),
        ),
        // properties() does not show the empty value either.
        await cleared(
          tagFor(
            30,
            simpleTag("TITLE", "T"),
            simpleTag("ARTIST", ""),
            original,
          ),
        ),
      ]).toStrictEqual([[], ["ARTIST"]]);
    });

    it(`[${backend}] half an element at the end of a field or tag hides no edit`, async () => {
      const half = new Uint8Array([0x42]);
      const removed = await edited(
        (file) => {
          expect(file.properties().artist).toStrictEqual(["Ann"]);
          file.setProperties({ artist: [] });
        },
        sourceWith(
          tagFor(
            30,
            simpleTag("GENRE", "Rock", half),
            simpleTag("ARTIST", "Ann"),
          ),
        ),
      );
      const set = await edited(
        (file) => file.setProperties({ title: ["New"] }),
        sourceWith(
          tagFor(50, simpleTag("TITLE", "Album")),
          tagFor(30, simpleTag("TITLE", "T"), half),
        ),
      );
      expect([
        await shown(removed, "artist"),
        await shown(set, "title"),
        await shown(set, "album"),
      ]).toStrictEqual([undefined, ["New"], ["Album"]]);
    });

    it(`[${backend}] a save is refused that would leave tags or pictures that cannot be read`, async () => {
      // Without an index, TagLib reads up to what it cannot make out, and nothing new behind it.
      const bytes = withoutIndex(source.slice());
      parts(bytes, TAGS)[0].whole.fill(0);
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      for (const edit of [
        (file: AudioFile) => file.setProperties({ title: ["New"] }),
        (file: AudioFile) =>
          file.addPicture({
            type: "FrontCover",
            mimeType: "image/png",
            data: new Uint8Array(64).fill(7),
          }),
      ]) {
        using file = await taglib.open(bytes.slice());
        // From the header of the file.
        expect(file.properties()).toStrictEqual({ title: ["Kiss"] });
        edit(file);
        expectThrows(() => file.save(), "SAVE_REFUSED", "unreadable-parts");
        expect(Buffer.from(file.getFileBuffer()).equals(bytes)).toBe(true);
      }
    });

    it(`[${backend}] the tags that TagLib reads can go from a file with others`, async () => {
      // Without an index, TagLib reads the last of these, and the other once that is gone.
      const forTrack = element(
        TAG,
        element(0x63c0, element(0x63c5, new Uint8Array([1]))),
        simpleTag("BPS", "1000"),
      );
      const bytes = await edited(
        (file) => {
          expect(file.properties().title).toStrictEqual(["T"]);
          file.setProperties({ title: [] });
        },
        withoutIndex(
          sourceHolding(
            element(TAGS, forTrack),
            element(TAGS, tagFor(30, simpleTag("TITLE", "T"))),
          ),
        ),
      );
      expect(tags(bytes).flatMap(({ fields }) => fields)).toStrictEqual([
        { name: "BPS", text: "1000", other: [], inner: [] },
      ]);
    });

    it(`[${backend}] thousands of values are replaced without a wait`, async () => {
      const values = (mark: string) =>
        Array.from({ length: 2500 }, (_, i) => `${mark} ${i}`);
      const many = await edited((file) => {
        // TagLib reads more fields in a larger file.
        file.addPicture({
          type: "FrontCover",
          mimeType: "image/png",
          data: new Uint8Array(1_000_000),
        });
        file.setProperties({ artist: values("old") });
      });
      const start = performance.now();
      const bytes = await edited(
        (file) => file.setProperties({ artist: values("new") }),
        many,
      );
      // Under a second; it was half a minute and more.
      expect(performance.now() - start).toBeLessThan(5000);
      expect(await shown(bytes, "artist")).toStrictEqual(values("new"));
    }, 300_000);

    it(`[${backend}] tags that state no size do not take in a picture`, async () => {
      const bytes = withoutIndex(source.slice());
      parts(bytes, TAGS)[0].whole.set([0x7f, 0xff], 4);
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      using file = await taglib.open(bytes);
      file.addPicture({
        type: "FrontCover",
        mimeType: "image/png",
        data: new Uint8Array(64).fill(7),
      });
      expect(file.save()).toBe(true);
      expect([
        file.getPictures().length,
        file.properties().artist,
      ]).toStrictEqual([1, ["John Smith", "Ann Lee"]]);
    });

    it(`[${backend}] a new field is not put where it cannot be read`, async () => {
      // Zeros at the end of a tag: TagLib then reads none of it.
      const bytes = source.slice();
      const damaged = elements(parts(bytes, TAGS)[0].body)[1];
      const last = elements(damaged.body).at(-1)!;
      last.whole.set([VOID, 0x80 | (last.whole.length - 6), 0, 0]);
      last.whole.fill(0, last.whole.length - 4);
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      using file = await taglib.open(bytes);
      const before = file.properties();
      file.setProperties({ genre: ["Jazz"], trackNumber: ["3"] });
      expect(file.save()).toBe(true);
      expect(file.properties()).toStrictEqual({
        ...before,
        genre: ["Jazz"],
        trackNumber: ["3"],
      });
      expect(hasWhole(file.getFileBuffer(), CHAPTERS)).toStrictEqual(
        hasWhole(source, CHAPTERS),
      );
    });

    it(`[${backend}] edits of every length leave a file that reads whole`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      for (let length = 0; length < 300; length += 1) {
        const text = "x".repeat(length + 1);
        using file = await taglib.open(source.slice());
        file.setProperties({ title: [text] });
        expect(file.save()).toBe(true);
        const bytes = file.getFileBuffer().slice();
        using again = await taglib.open(bytes);
        const segment = elements(bytes).find(({ id }) => id === SEGMENT)!;
        expect(bytes.byteOffset + bytes.length).toBe(
          segment.whole.byteOffset + segment.whole.length,
        );
        expect([
          again.properties().title,
          again.properties().album,
          count(parts(bytes, TAGS)[0].whole),
        ]).toStrictEqual([
          [text],
          ["Das Album"],
          // The number of the album's level is new.
          count(parts(source, TAGS)[0].whole) + 1,
        ]);
      }
    });
  }
});
