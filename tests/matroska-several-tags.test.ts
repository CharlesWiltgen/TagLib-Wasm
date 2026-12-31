/**
 * Matroska files with several parts for tags or for attachments. TagLib reads the last of each.
 *
 * live-chrome-saved-twice.webm is a real one: a recording by Chrome that TagLib-Wasm 3.0.3 saved
 * twice. As it did not find its own tags again, it added new ones. First came the title "First",
 * the artist "Ann", the track 3 of 12 and a picture of ones, then the title "Second", the track 5
 * and a picture of twos.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { clearTags } from "../src/simple/index.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { replaceAudioFilePictureByType } from "../src/taglib/audio-file-surface.ts";

const FOLDER = "tests/test-files/matroska";
const recording = await readFile(`${FOLDER}/live-chrome.webm`);
const twice = await readFile(`${FOLDER}/live-chrome-saved-twice.webm`);

/** An element with a size of eight bytes; \a id is in hex. */
function element(id: string, ...content: (string | Uint8Array)[]): Buffer {
  const body = Buffer.concat(content.map((each) => Buffer.from(each)));
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE((1n << 56n) | BigInt(body.length));
  return Buffer.concat([Buffer.from(id, "hex"), size, body]);
}
const field = (name: string, value: string, ...inside: Uint8Array[]) =>
  element("67c8", element("45a3", name), element("4487", value), ...inside);
const tagFor = (targets: Uint8Array[], ...fields: Uint8Array[]) =>
  element("7373", element("63c0", ...targets), ...fields);
const tagsWith = (...tags: Uint8Array[]) => element("1254c367", ...tags);
const TRACK = [element("63c5", Uint8Array.of(1))];
const attached = (name: string, type: string, uid: number, data: Uint8Array) =>
  element(
    "61a7",
    element("466e", name),
    element("4660", type),
    element("465c", data),
    element("46ae", Uint8Array.of(uid)),
  );
const attachments = (...files: Uint8Array[]) => element("1941a469", ...files);
const PNG = "image/png";
const bytesOf = (value: number) => new Uint8Array(40).fill(value);
/** The recording, which has no index, with \a parts at its end. */
const recordingWith = (...parts: Uint8Array[]) =>
  Buffer.concat([recording, ...parts]);

const count = (bytes: Uint8Array, text: string | Uint8Array) =>
  Buffer.from(bytes)
    .toString("latin1")
    .split(Buffer.from(text).toString("latin1")).length - 1;
const partsOf = (bytes: Uint8Array) => ({
  tags: count(bytes, Buffer.from("1254c367", "hex")),
  attachments: count(bytes, Buffer.from("1941a469", "hex")),
});

describe("a Matroska file with several parts for tags", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (bytes: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(
        Uint8Array.from(bytes),
      );
    const read = async (bytes: Uint8Array) => {
      using file = await open(bytes);
      return {
        ...file.properties(),
        pictures: file.getPictures().map(({ data }) => data[0]),
      };
    };
    const edited = async (
      bytes: Uint8Array,
      edit: (file: AudioFile) => unknown,
    ) => {
      using file = await open(bytes);
      edit(file);
      expect(file.save()).toBe(true);
      const after = file.getFileBuffer().slice();
      // All in front of the tags, but for the size that the segment states.
      const audio = recording.subarray(recording.indexOf("1f43b675", 0, "hex"));
      expect(count(after, audio)).toBe(1);
      return after;
    };
    const SHOWN = {
      title: ["Second"],
      artist: ["Ann"],
      trackNumber: ["5"],
      pictures: [2],
    };

    it(`[${backend}] shows each field from the newest part that has it`, async () => {
      // The total of 12 belongs to track 3.
      expect(await read(twice)).toStrictEqual(SHOWN);
    });

    it(`[${backend}] shows a total from the newest part that it fits`, async () => {
      const part = (...fields: [string, string][]) =>
        tagsWith(
          tagFor(
            [element("68ca", Uint8Array.of(30))],
            ...fields.map(([name, value]) => field(name, value)),
          ),
        );
      const source = recordingWith(
        part(["TOTAL_PARTS", "9"]),
        part(["PART_NUMBER", "3"], ["TOTAL_PARTS", "12"]),
        part(["PART_NUMBER", "5"]),
      );
      expect(await read(source)).toStrictEqual({
        trackNumber: ["5"],
        totalTracks: ["9"],
        pictures: [],
      });
    });

    it(`[${backend}] leaves a file alone whose index leads to one of the parts`, async () => {
      const seek = (at: number) => {
        const position = Buffer.alloc(4);
        position.writeUInt32BE(at);
        return element(
          "114d9b74",
          element(
            "4dbb",
            element("53ab", Buffer.from("1254c367", "hex")),
            element("53ac", position),
          ),
        );
      };
      const start = recording.indexOf("1549a966", 0, "hex");
      const older = tagsWith(tagFor([], field("ARTIST", "Ann")));
      const newer = tagsWith(tagFor([], field("TITLE", "New")));
      const body = [recording.subarray(start), older];
      const at = seek(0).length + Buffer.concat(body).length;
      const source = Buffer.concat([
        recording.subarray(0, start),
        seek(at),
        ...body,
        newer,
      ]);
      const bytes = await edited(source, (file) => {
        expect(file.properties()).toStrictEqual({ title: ["New"] });
        file.setProperties({ title: ["Newer"] });
      });
      expect([await read(bytes), count(bytes, older)]).toStrictEqual([
        { title: ["Newer"], pictures: [] },
        1,
      ]);
    });

    it(`[${backend}] an edit leaves one part, without the values that were not shown`, async () => {
      const bytes = await edited(twice, (file) =>
        file.setProperties({ title: ["Third"] }),
      );
      expect({
        shown: await read(bytes),
        first: count(bytes, "First"),
        second: count(bytes, "Second"),
        ...partsOf(bytes),
      }).toStrictEqual({
        shown: { ...SHOWN, title: ["Third"] },
        first: 0,
        second: 0,
        tags: 1,
        attachments: 2,
      });
    });

    it(`[${backend}] a removed field does not come back`, async () => {
      const bytes = await edited(twice, (file) =>
        file.setProperties({ title: [], trackNumber: [] }),
      );
      expect(await read(bytes)).toStrictEqual({
        artist: ["Ann"],
        pictures: [2],
      });
    });

    it(`[${backend}] a removed picture does not come back, and the tags stay`, async () => {
      const bytes = await edited(twice, (file) => file.removePictures());
      expect([await read(bytes), partsOf(bytes)]).toStrictEqual([
        { ...SHOWN, pictures: [] },
        { tags: 2, attachments: 0 },
      ]);
    });

    it(`[${backend}] nothing is left once all is removed`, async () => {
      const bytes = await edited(twice, (file) => {
        file.removePictures();
        file.setProperties(
          Object.fromEntries(
            Object.keys(file.properties()).map((k) => [k, []]),
          ),
        );
      });
      expect({
        shown: await read(bytes),
        ...partsOf(bytes),
        texts: ["First", "Second", "Ann"].map((text) => count(bytes, text)),
        pictures: [1, 2].map((value) => count(bytes, bytesOf(value))),
      }).toStrictEqual({
        shown: { pictures: [] },
        tags: 0,
        attachments: 0,
        texts: [0, 0, 0],
        pictures: [0, 0],
      });
    });

    // A baseline: it holds without the merge too.
    it(`[${backend}] writing back what was read changes nothing`, async () => {
      using file = await open(twice);
      file.setProperties(file.properties());
      file.setPictures(file.getPictures());
      file.save();
      expect(Buffer.from(file.getFileBuffer()).equals(twice)).toBe(true);
    });

    it(`[${backend}] a picture that only an older part has is shown, and stays through an edit`, async () => {
      const font = attached("a.ttf", "font/ttf", 7, bytesOf(7));
      const source = recordingWith(
        attachments(attached("cover.png", PNG, 1, bytesOf(1)), font),
        attachments(attached("b.ttf", "font/ttf", 8, bytesOf(8))),
      );
      const titled = await edited(source, (file) =>
        file.setProperties({ title: ["T"] }),
      );
      const added = await edited(source, (file) =>
        file.addPicture({
          type: "Other",
          mimeType: PNG,
          data: bytesOf(3),
        }),
      );
      const removed = await edited(source, (file) => file.removePictures());
      expect([
        await read(source),
        await read(titled),
        await read(added),
        await read(removed),
        // The fonts are no pictures.
        [added, removed].map((bytes) => [
          count(bytes, bytesOf(7)),
          count(bytes, bytesOf(8)),
          partsOf(bytes).attachments,
        ]),
      ]).toStrictEqual([
        { pictures: [1] },
        { title: ["T"], pictures: [1] },
        { pictures: [1, 3] },
        { pictures: [] },
        [
          [1, 1, 1],
          [1, 1, 1],
        ],
      ]);
    });

    it(`[${backend}] an edit keeps what an older part holds beside the fields shown`, async () => {
      const inner = field("SORT_WITH", "Lee, Ann");
      const source = recordingWith(
        tagsWith(
          tagFor([], field("TITLE", "Old"), field("ARTIST", "Ann Lee", inner)),
          tagFor(TRACK, field("BPS", "1000")),
        ),
        tagsWith(tagFor([], field("TITLE", "New"))),
      );
      const bytes = await edited(source, (file) => {
        expect(file.properties()).toStrictEqual({
          title: ["New"],
          artist: ["Ann Lee"],
        });
        file.setProperties({ title: ["Newer"] });
      });
      expect({
        shown: await read(bytes),
        tags: partsOf(bytes).tags,
        texts: ["Old", "Lee, Ann", "1000"].map((text) => count(bytes, text)),
      }).toStrictEqual({
        shown: { title: ["Newer"], artist: ["Ann Lee"], pictures: [] },
        tags: 1,
        texts: [0, 1, 1],
      });
    });

    it(`[${backend}] a damaged older part is neither shown nor written over`, async () => {
      const half = Uint8Array.of(0x42);
      const damaged = tagsWith(tagFor([], field("ARTIST", "Ann", half)));
      const source = recordingWith(
        damaged,
        tagsWith(tagFor([], field("TITLE", "New"))),
      );
      const bytes = await edited(source, (file) => {
        expect(file.properties()).toStrictEqual({ title: ["New"] });
        file.setProperties({ title: ["Newer"] });
      });
      expect([await read(bytes), count(bytes, damaged)]).toStrictEqual([
        { title: ["Newer"], pictures: [] },
        1,
      ]);
    });

    it(`[${backend}] an older part of a few bytes is taken out without the next one`, async () => {
      const source = recordingWith(
        Buffer.from("1254c36780", "hex"),
        attachments(attached("a.ttf", "font/ttf", 7, bytesOf(7))),
        tagsWith(tagFor([], field("TITLE", "New"))),
      );
      const bytes = await edited(source, (file) =>
        file.setProperties({ title: ["Newer"] }),
      );
      // Empty space of five bytes, then the attachments.
      const next = Buffer.from("ec830000001941a469", "hex");
      expect([
        await read(bytes),
        Buffer.from(bytes).indexOf(next),
        count(bytes, bytesOf(7)),
      ]).toStrictEqual([
        { title: ["Newer"], pictures: [] },
        recording.length,
        1,
      ]);
    });

    it(`[${backend}] saves a file with many fields in an older part`, async () => {
      // TagLib reads 1,024 elements. The file has fewer, but not if one part counts twice.
      const many = Array.from({ length: 200 }, (_, i) => `v${i}`);
      const source = recordingWith(
        tagsWith(tagFor([], ...many.map((each) => field("GENRE", each)))),
        tagsWith(tagFor([], field("TITLE", "New"))),
      );
      const bytes = await edited(source, (file) =>
        file.setProperties({ title: ["Newer"] }),
      );
      expect(await read(bytes)).toStrictEqual({
        title: ["Newer"],
        genre: many,
        pictures: [],
      });
    });

    it(`[${backend}] an attached file goes only where another part has the same`, async () => {
      const font = attached("a.ttf", "font/ttf", 7, bytesOf(7));
      const source = recordingWith(
        // One with the UID of another, and one with that of the picture.
        attachments(attached("a.ttf", "font/ttf", 7, bytesOf(6)), font),
        attachments(attached("b.ttf", "font/ttf", 1, bytesOf(8))),
        attachments(font, attached("cover.png", PNG, 1, bytesOf(1))),
      );
      const bytes = await edited(source, (file) => file.removePictures());
      expect({
        ...partsOf(bytes),
        files: [6, 7, 8, 1].map((each) => count(bytes, bytesOf(each))),
      }).toStrictEqual({ tags: 0, attachments: 1, files: [1, 1, 1, 0] });
    });

    const HALF = Uint8Array.of(0x42);
    const NEW = field("TITLE", "New");
    for (const [where, newest] of [
      ["the part", tagsWith(tagFor([], NEW), HALF)],
      ["its last tag", tagsWith(tagFor([], NEW, HALF))],
      ["its last field", tagsWith(tagFor([], field("TITLE", "New", HALF)))],
      // Its size takes in all that follows.
      [
        "a part without a size",
        Buffer.concat([
          Buffer.from("1254c36701ffffffffffffff", "hex"),
          tagFor([], NEW),
        ]),
      ],
    ] as const) {
      it(`[${backend}] damage at the end of the newest part hides nothing: ${where}`, async () => {
        const source = recordingWith(
          tagsWith(tagFor([], field("TITLE", "Old"), field("ARTIST", "Ann"))),
          newest,
        );
        const shown = { title: ["New"], artist: ["Ann"] };
        const genre = await edited(source, (file) => {
          expect(file.properties()).toStrictEqual(shown);
          file.setProperties({ genre: ["Pop"] });
        });
        const picture = await edited(source, (file) =>
          file.addPicture({ type: "Other", mimeType: PNG, data: bytesOf(3) }),
        );
        expect([await read(genre), await read(picture)]).toStrictEqual([
          { ...shown, genre: ["Pop"], pictures: [] },
          { ...shown, pictures: [3] },
        ]);
      });
    }

    it(`[${backend}] damage inside the newest part does not hide the older title`, async () => {
      const source = recordingWith(
        tagsWith(tagFor([], field("TITLE", "Old"), field("ARTIST", "Ann"))),
        tagsWith(tagFor([], NEW, HALF), tagFor([], field("GENRE", "Pop"))),
      );
      const shown = { title: ["Old"], artist: ["Ann"], genre: ["Pop"] };
      const bytes = await edited(source, (file) => {
        expect(file.properties()).toStrictEqual(shown);
        file.setProperties({ comment: ["C"] });
      });
      expect(await read(bytes)).toStrictEqual({
        ...shown,
        comment: ["C"],
        pictures: [],
      });
    });

    it(`[${backend}] a tag that is read in spite of damage hides the older one`, async () => {
      const source = recordingWith(
        tagsWith(tagFor([], field("TITLE", "Old"), field("ARTIST", "Ann"))),
        tagsWith(tagFor([], field("GENRE", "Pop", Uint8Array.of(0)), NEW)),
      );
      const shown = { title: ["New"], artist: ["Ann"], genre: ["Pop"] };
      const bytes = await edited(source, (file) => {
        expect(file.properties()).toStrictEqual(shown);
        file.setProperties({ comment: ["C"] });
      });
      expect(await read(bytes)).toStrictEqual({
        ...shown,
        comment: ["C"],
        pictures: [],
      });
    });

    it(`[${backend}] an edit keeps the bytes of a damaged field that hides nothing`, async () => {
      // It states more bytes than its tag has.
      const broken = Buffer.concat([
        Buffer.from("67c801000000000000ff", "hex"),
        element("45a3", "COMMENT"),
        element("4487", "for others"),
      ]);
      const source = recordingWith(
        tagsWith(tagFor([], field("ARTIST", "Ann"))),
        tagsWith(tagFor([], broken)),
      );
      const bytes = await edited(source, (file) =>
        file.setProperties({ title: ["T"] }),
      );
      expect([await read(bytes), count(bytes, broken)]).toStrictEqual([
        { title: ["T"], artist: ["Ann"], pictures: [] },
        1,
      ]);
    });

    it(`[${backend}] a part with damage inside does not hide the others`, async () => {
      const damaged = tagsWith(
        tagFor([], field("COMMENT", "C"), HALF),
        tagFor([], field("GENRE", "Pop")),
      );
      const source = recordingWith(
        tagsWith(tagFor([], field("TITLE", "Old"), field("ARTIST", "Ann"))),
        damaged,
        tagsWith(tagFor([], NEW)),
      );
      const shown = { title: ["New"], artist: ["Ann"] };
      const bytes = await edited(source, (file) => {
        expect(file.properties()).toStrictEqual(shown);
        file.setProperties({ comment: ["Mine"] });
      });
      expect([await read(bytes), count(bytes, damaged)]).toStrictEqual([
        { ...shown, comment: ["Mine"], pictures: [] },
        1,
      ]);
    });

    const cover = attached("cover.png", PNG, 1, bytesOf(1));
    for (const [where, newest] of [
      ["the part", attachments(cover, HALF)],
      ["its file", attachments(element("61a7", cover.subarray(10), HALF))],
      [
        "a part without a size",
        Buffer.concat([Buffer.from("1941a46901ffffffffffffff", "hex"), cover]),
      ],
    ] as const) {
      it(`[${backend}] a title can be set behind damaged attachments: ${where}`, async () => {
        const source = recordingWith(
          attachments(
            attached("a.ttf", "font/ttf", 7, bytesOf(7)),
            attached("old.png", PNG, 2, bytesOf(2)),
          ),
          newest,
        );
        const bytes = await edited(source, (file) =>
          file.setProperties({ title: ["T"] }),
        );
        expect([await read(bytes), count(bytes, bytesOf(7))]).toStrictEqual([
          { title: ["T"], pictures: [1] },
          1,
        ]);
      });
    }

    it(`[${backend}] an older attached file without a size keeps those behind it`, async () => {
      const older = attachments(
        Buffer.concat([
          Buffer.from("61a701ffffffffffffff", "hex"),
          attached("a.ttf", "font/ttf", 7, bytesOf(7)).subarray(10),
        ]),
        attached("b.ttf", "font/ttf", 8, bytesOf(8)),
      );
      const source = recordingWith(older, attachments(cover));
      const bytes = await edited(source, (file) => file.removePictures());
      expect(count(bytes, older)).toBe(1);
    });

    it(`[${backend}] a picture is replaced, not a font with its UID`, async () => {
      const source = recordingWith(
        attachments(attached("a.ttf", "font/ttf", 1, bytesOf(7)), cover),
      );
      const bytes = await edited(source, (file) =>
        replaceAudioFilePictureByType(file, {
          type: "Other",
          mimeType: PNG,
          data: bytesOf(3),
        }),
      );
      expect([await read(bytes), count(bytes, bytesOf(7))]).toStrictEqual([
        { pictures: [3] },
        1,
      ]);
    });

    it(`[${backend}] of a newest part that is damaged at its end, the rest stays`, async () => {
      // TagLib does not read what stands in a field.
      const inner = field("SORT_WITH", "Lee, Ann");
      const source = recordingWith(
        tagsWith(tagFor([], field("TITLE", "Old"))),
        tagsWith(tagFor([], field("ARTIST", "Ann Lee", inner)), HALF),
      );
      const bytes = await edited(source, (file) =>
        file.setProperties({ genre: ["Pop"] }),
      );
      expect([await read(bytes), count(bytes, inner)]).toStrictEqual([
        { title: ["Old"], artist: ["Ann Lee"], genre: ["Pop"], pictures: [] },
        1,
      ]);
    });

    it(`[${backend}] an edit keeps what an older part holds for other tracks, or for others`, async () => {
      const track = (uid: number) => element("63c5", Uint8Array.of(uid));
      const unknown = element("4dff", "not of this list");
      const source = recordingWith(
        tagsWith(
          tagFor([track(2), track(1)], field("BPS", "1000")),
          tagFor([track(1)], field("BPS", "1500")),
          unknown,
        ),
        tagsWith(tagFor([track(1)], field("BPS", "2000")), tagFor([], NEW)),
      );
      const bytes = await edited(source, (file) =>
        file.setProperties({ title: ["Newer"] }),
      );
      expect({
        tags: partsOf(bytes).tags,
        texts: ["1000", "1500", "2000", unknown].map((text) =>
          count(bytes, text),
        ),
      }).toStrictEqual({ tags: 1, texts: [1, 0, 1, 1] });
    });

    it(`[${backend}] a damaged older part for attachments is neither shown nor written over`, async () => {
      const damaged = attachments(
        attached("old.png", PNG, 2, bytesOf(2)),
        // This one has no data.
        element("61a7", element("466e", "b.ttf")),
      );
      const source = recordingWith(
        damaged,
        attachments(attached("a.ttf", "font/ttf", 7, bytesOf(7))),
      );
      expect((await read(source)).pictures).toStrictEqual([]);
      const bytes = await edited(source, (file) =>
        file.addPicture({ type: "Other", mimeType: PNG, data: bytesOf(3) }),
      );
      expect([
        (await read(bytes)).pictures,
        count(bytes, damaged),
        count(bytes, bytesOf(7)),
      ]).toStrictEqual([[3], 1, 1]);
    });

    // A baseline, as above.
    it(`[${backend}] a tag that is added and removed again leaves no part`, async () => {
      const once = await edited(recording, (file) =>
        file.setProperties({ title: ["T"] }),
      );
      const undone = await edited(once, (file) =>
        file.setProperties({ title: [] }),
      );
      expect(partsOf(undone)).toStrictEqual({ tags: 0, attachments: 0 });
    });
  }

  it("clearTags() leaves no tag and no picture", async () => {
    const bytes = await clearTags(Uint8Array.from(twice));
    expect({
      ...partsOf(bytes),
      texts: ["First", "Second", "Ann"].map((text) => count(bytes, text)),
      pictures: [1, 2].map((value) => count(bytes, bytesOf(value))),
    }).toStrictEqual({
      tags: 0,
      attachments: 0,
      texts: [0, 0, 0],
      pictures: [0, 0],
    });
  });
});
