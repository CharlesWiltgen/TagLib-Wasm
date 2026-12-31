/**
 * @fileoverview M4A files whose tags are QuickTime "keyed" metadata: the names stand in a
 * list of keys, as ffmpeg writes them with `-movflags use_metadata_tags`.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { clearTags } from "../src/simple/index.ts";

const KEYED = "lib/taglib/tests/data/keyed.m4a";
const TAGS = {
  album: ["Support calls"],
  artist: ["Test caller"],
  encodedBy: ["Lavf61.7.100"],
  title: ["Call 17"],
  SESSION_ID: ["case-17"],
};
const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};
const atom = (name: string, ...body: Buffer[]) => {
  const content = Buffer.concat(body);
  return Buffer.concat([
    u32(content.length + 8),
    Buffer.from(name, "latin1"),
    content,
  ]);
};
const text = (name: string, value: string) =>
  atom(name, atom("data", u32(1), u32(0), Buffer.from(value)));
/** The custom field \a name, as an ordinary atom. */
const customText = (name: string, value: string) =>
  atom(
    "----",
    atom("mean", u32(0), Buffer.from("com.apple.iTunes")),
    atom("name", u32(0), Buffer.from(name)),
    atom("data", u32(1), u32(0), Buffer.from(value)),
  );
const PATH = ["moov", "udta", "meta", "ilst"];
/** Where each atom of PATH starts. */
const pathIn = (file: Buffer) =>
  PATH.reduce<number[]>(
    (at, name) => [...at, file.indexOf(name, at.at(-1) ?? 0, "latin1") - 4],
    [],
  );
const listIn = (file: Buffer) => pathIn(file).at(-1)!;
function childrenOf(file: Buffer, list: number): number[] {
  const starts: number[] = [];
  const end = list + file.readUInt32BE(list);
  for (let at = list + 8; at < end; at += file.readUInt32BE(at))
    starts.push(at);
  return starts;
}
/** \a source, whose audio comes first, with \a atoms at the end of its tag list. */
function withOrdinary(source: Uint8Array, ...atoms: Buffer[]): Uint8Array {
  const file = Buffer.from(source);
  const more = Buffer.concat(atoms);
  const starts = pathIn(file);
  const list = starts.at(-1)!;
  const end = list + file.readUInt32BE(list);
  for (const at of starts)
    file.writeUInt32BE(file.readUInt32BE(at) + more.length, at);
  return new Uint8Array(
    Buffer.concat([file.subarray(0, end), more, file.subarray(end)]),
  );
}
/** \a source, whose audio comes first, with more \a fields under keys. */
function withKeys(
  source: Uint8Array,
  fields: readonly (readonly [string, string])[],
): Uint8Array {
  const file = Buffer.from(source);
  const [moov, udta, meta] = pathIn(file);
  const keys = file.indexOf("keys", meta, "latin1") - 4;
  const end = keys + file.readUInt32BE(keys);
  const count = file.readUInt32BE(keys + 12);
  const more = Buffer.concat(
    fields.map(([key]) => atom("mdta", Buffer.from(key))),
  );
  for (const at of [moov, udta, meta, keys])
    file.writeUInt32BE(file.readUInt32BE(at) + more.length, at);
  file.writeUInt32BE(count + fields.length, keys + 12);
  return withOrdinary(
    new Uint8Array(
      Buffer.concat([file.subarray(0, end), more, file.subarray(end)]),
    ),
    ...fields.map(([, value], i) =>
      text(u32(count + 1 + i).toString("latin1"), value),
    ),
  );
}
/** A key that is no known field, and its value. */
const UNKNOWN = ["session_id", "case-17"];

for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] an M4A with keyed metadata`, () => {
    const open = async (bytes?: Uint8Array) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      return tl.open(bytes ?? new Uint8Array(await readFile(KEYED)));
    };
    const holdsUnknown = (file: AudioFile) =>
      UNKNOWN.every((text) =>
        Buffer.from(file.getFileBuffer()).includes(Buffer.from(text)),
      );

    it("shows its tags", async () => {
      using file = await open();
      expect(file.properties()).toStrictEqual(TAGS);
    });

    it("keeps every other field through an edit of one", async () => {
      const edits: [Record<string, string[]>, object][] = [
        [{ title: ["New"] }, { ...TAGS, title: ["New"] }],
        [{ composer: ["Cy"] }, { ...TAGS, composer: ["Cy"] }],
        [{ album: [] }, { ...TAGS, album: undefined }],
      ];
      for (const [edit, wanted] of edits) {
        using file = await open();
        expect(file.setProperties(edit).notStored).toStrictEqual([]);
        expect(file.save()).toBe(true);
        using reopened = await open(file.getFileBuffer());
        expect({ ...reopened.properties() }).toEqual(wanted);
        expect(holdsUnknown(reopened)).toBe(true);
      }
    });

    it("stores what has no key as ordinary tags, through several saves", async () => {
      const picture = {
        mimeType: "image/png",
        data: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 1, 2, 3),
        type: "FrontCover" as const,
      };
      let bytes = new Uint8Array(await readFile(KEYED));
      const edits: ((file: AudioFile) => unknown)[] = [
        (f) => f.setRating(0.8),
        (f) => f.setPictures([picture]),
        (f) => f.setLyrics([{ text: "La la" }]),
        (f) => f.tag().setTrack(7),
        (f) => f.setProperties({ "X-MINE": ["x"], title: ["New"] }),
        (f) => f.setMP4Item("----:org.x:y", "z"),
      ];
      for (const edit of edits) {
        using file = await open(bytes);
        edit(file);
        expect(file.save()).toBe(true);
        bytes = new Uint8Array(file.getFileBuffer());
      }
      using file = await open(bytes);
      const { artist, album, encodedBy, title, SESSION_ID } = file.properties();
      expect({ artist, album, encodedBy, title, SESSION_ID }).toStrictEqual({
        ...TAGS,
        title: ["New"],
      });
      expect([
        file.getRating(),
        file.getPictures().map(({ data }) => [...data]),
        file.getLyrics().map(({ text }) => text),
        file.tag().track,
        file.getProperty("X-MINE"),
        file.getMP4Item("----:org.x:y"),
        holdsUnknown(file),
      ]).toStrictEqual([
        0.8,
        [[...picture.data]],
        ["La la"],
        7,
        ["x"],
        "z",
        true,
      ]);
    });

    it("reads the ordinary tags that an earlier release wrote beside the keys", async () => {
      const source = withOrdinary(
        new Uint8Array(await readFile(KEYED)),
        text("\xa9nam", "Edited"),
        text("aART", "Band"),
        atom("junk", Buffer.from("not readable")),
      );
      const wanted = { ...TAGS, title: ["Edited"], albumArtist: ["Band"] };
      using file = await open(source.slice());
      expect(file.properties()).toStrictEqual(wanted);
      file.setProperty("comment", "New");
      expect(file.save()).toBe(true);
      const saved = Buffer.from(file.getFileBuffer());
      using again = await open(new Uint8Array(saved));
      expect(again.properties()).toStrictEqual({ ...wanted, comment: ["New"] });
      // The title is where the key is now, and nowhere else.
      expect([
        saved.includes("Call 17"),
        saved.includes("\xa9nam", 0, "latin1"),
        saved.includes("not readable"),
      ]).toStrictEqual([false, false, true]);
      again.setProperties({ title: [], albumArtist: [] });
      expect(again.save()).toBe(true);
      using removed = await open(again.getFileBuffer());
      const { title: _, ...rest } = TAGS;
      expect(removed.properties()).toStrictEqual({ ...rest, comment: ["New"] });
    });

    it("stores a new field behind a last one that states no size", async () => {
      const whole = Buffer.from(await readFile(KEYED));
      const last = childrenOf(whole, listIn(whole)).at(-1)!;
      whole.writeUInt32BE(0, last);
      using file = await open(new Uint8Array(whole));
      expect(file.properties()).toStrictEqual(TAGS);
      file.setProperties({ comment: ["New"], albumArtist: ["Band"] });
      expect(file.save()).toBe(true);
      using again = await open(file.getFileBuffer());
      expect(again.properties()).toStrictEqual({
        ...TAGS,
        comment: ["New"],
        albumArtist: ["Band"],
      });
    });

    it("stores fields in front of zeros at the end of the list", async () => {
      for (const zeros of [8, 12, 100]) {
        using file = await open(
          withOrdinary(
            new Uint8Array(await readFile(KEYED)),
            text("cprt", "Mine"),
            Buffer.alloc(zeros),
          ),
        );
        file.setProperties({ composer: ["Prince"], title: ["New"] });
        expect(file.save()).toBe(true);
        using again = await open(file.getFileBuffer());
        expect(again.properties()).toStrictEqual({
          ...TAGS,
          composer: ["Prince"],
          copyright: ["Mine"],
          title: ["New"],
        });
      }
    });

    it("shows the fields that ffmpeg names in its own way, and edits them there", async () => {
      const source = withKeys(new Uint8Array(await readFile(KEYED)), [
        ["track", "3/12"],
        ["date", "2020-05-01"],
        ["album_artist", "Band"],
        ["rate", "60"],
        ["ISRC", "USX"],
      ]);
      using file = await open(source);
      const shown = {
        ...TAGS,
        trackNumber: ["3/12"],
        date: ["2020-05-01"],
        albumArtist: ["Band"],
        RATING: ["0.6"],
        isrc: ["USX"],
      };
      expect(file.properties()).toStrictEqual(shown);
      file.setProperties({ date: ["2021"], albumArtist: [] });
      file.setRating(0.8);
      expect(file.save()).toBe(true);
      const { albumArtist: _, ...rest } = shown;
      using again = await open(file.getFileBuffer());
      expect(again.properties()).toStrictEqual({
        ...rest,
        date: ["2021"],
        RATING: ["0.8"],
      });
      const saved = Buffer.from(again.getFileBuffer());
      expect(
        ["2020-05-01", "Band", "creationdate", "rate", "case-17"].map(
          (text) => saved.toString("latin1").split(text).length - 1,
        ),
      ).toStrictEqual([0, 0, 0, 1, 1]);
    });

    it("stores custom fields once, also where the file has them already", async () => {
      const count = (file: AudioFile, text: string) =>
        Buffer.from(file.getFileBuffer()).toString("latin1").split(text)
          .length - 1;
      const edit = {
        replayGainTrackGain: ["-12.00 dB"],
        isrc: ["NEW"],
        "X-MINE": ["mine"],
      };
      const plain = new Uint8Array(await readFile(KEYED));
      const keyed = withKeys(plain, [["ISRC", "OLD"]]);
      const ordinary = withOrdinary(plain, customText("ISRC", "OLD"));
      for (const source of [plain, keyed, ordinary]) {
        using file = await open(source.slice());
        file.setProperties(edit);
        expect(file.save()).toBe(true);
        using again = await open(file.getFileBuffer());
        expect(again.properties()).toStrictEqual({ ...TAGS, ...edit });
        expect(
          ["ISRC", "NEW", "X-MINE", "mine", "-12.00 dB", "OLD"].map((text) =>
            count(again, text),
          ),
        ).toStrictEqual([1, 1, 1, 1, 1, 0]);
        // Under a key, where other programs with TagLib find them.
        expect(
          ["mdtaISRC", "mdtaX-MINE"].map((text) => count(again, text)),
        ).toStrictEqual([1, 1]);
      }
    });

    it("keeps the bytes of ordinary tags that are not edited", async () => {
      const data = (type: number, language: number, value: Buffer) =>
        atom("data", u32(type), u32(language), value);
      const custom = (name: string, ...values: Buffer[]) =>
        atom(
          "----",
          atom("mean", u32(0), Buffer.from("com.apple.iTunes")),
          atom("name", u32(0), Buffer.from(name)),
          ...values,
        );
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
      const ordinary = [
        custom("NUMBER", data(21, 0, Buffer.from([0, 0, 1, 0]))),
        custom("BINARY", data(0, 0, Buffer.from([0xff, 0xfe, 0, 1]))),
        custom("TEXT", data(1, 0, Buffer.from("one"))),
        atom("trkn", data(0, 0, Buffer.from([0, 0, 0, 3, 0, 12, 0, 0]))),
        atom("tmpo", data(21, 0, Buffer.from([0, 0, 0, 120]))),
        atom("aART", data(1, 0x55c4, Buffer.from("Band"))),
        atom("covr", data(14, 0, png), atom("name", Buffer.from("a.png"))),
        atom("rate", data(1, 0, Buffer.from("60"))),
      ];
      let bytes = withOrdinary(
        new Uint8Array(await readFile(KEYED)),
        ...ordinary,
      );
      for (const title of ["One", "Two"]) {
        using file = await open(bytes);
        const before = { ...file.properties(), title: [title] };
        file.setProperty("title", title);
        expect(file.save()).toBe(true);
        bytes = new Uint8Array(file.getFileBuffer());
        using again = await open(bytes.slice());
        expect(again.properties()).toStrictEqual(before);
      }
      const saved = Buffer.from(bytes);
      expect(ordinary.map((one) => saved.includes(one))).toStrictEqual(
        ordinary.map(() => true),
      );
    });

    it("holds a field once after an edit, wherever it was", async () => {
      const source = withOrdinary(
        withKeys(new Uint8Array(await readFile(KEYED)), [
          ["album_artist", "Key"],
        ]),
        text("aART", "Ordinary"),
        text("soar", "Sorted"),
      );
      using file = await open(source);
      expect(file.getProperty("albumArtist")).toStrictEqual(["Ordinary"]);
      file.setProperties({ albumArtist: ["New"], artistSort: ["Newer"] });
      expect(file.save()).toBe(true);
      const saved = Buffer.from(file.getFileBuffer());
      using again = await open(new Uint8Array(saved));
      expect(again.getProperty("albumArtist")).toStrictEqual(["New"]);
      expect(again.getProperty("artistSort")).toStrictEqual(["Newer"]);
      expect(
        ["Key", "Ordinary", "Sorted"].map((old) => saved.includes(old)),
      ).toStrictEqual([false, false, false]);
    });

    it("is without tags once they are cleared", async () => {
      const source = withOrdinary(
        new Uint8Array(await readFile(KEYED)),
        text("aART", "Band"),
      );
      const cleared = await clearTags(source);
      using file = await open(cleared);
      expect(file.properties()).toStrictEqual({});
      const bytes = Buffer.from(cleared);
      expect([bytes.includes("Band"), bytes.includes("Call 17")]).toStrictEqual(
        [false, false],
      );
    });
  });
}
