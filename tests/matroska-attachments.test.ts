/**
 * Files attached to a Matroska file, such as pictures, also those that TagLib cannot read. mkvmerge
 * wrote attachments.mka, with a cover and a text file. The damage is made here.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { clearTags } from "../src/simple/index.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";

const FOLDER = "tests/test-files/matroska";
const source = await readFile(`${FOLDER}/attachments.mka`);
const recording = await readFile(`${FOLDER}/live-chrome.webm`);

const hex = (text: string) => Buffer.from(text, "hex");
const NAME = "466e";
const DATA = "465c";
const ATTACHED = "61a7";
/** Where the attachments start: a cover of 74 bytes, then notes of 44. */
const START = source.lastIndexOf(hex("1941a469"));
const END = source.indexOf(hex("1f43b675"));
const NOTES = source.indexOf(hex(ATTACHED), START + 20);
const contentAt = (from: number, size: number) => {
  const at = source.indexOf(hex(DATA), from) + 3;
  return source.subarray(at, at + size);
};
const cover = contentAt(START, 74);
const notes = contentAt(NOTES, 44);

/** The file with another \a byte in the place \a at. */
const withByte = (at: number, byte: number) => {
  const bytes = Buffer.from(source);
  bytes[at] = byte;
  return bytes;
};
/** The file where the element \a id behind \a from has an unknown ID. */
const without = (id: string, from: number) =>
  withByte(source.indexOf(hex(id), from) + 1, 0x7f);

/** An element with a size of eight bytes; \a id is in hex. */
function element(id: string, ...content: (string | Uint8Array)[]): Buffer {
  const body = Buffer.concat(content.map((each) => Buffer.from(each)));
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE((1n << 56n) | BigInt(body.length));
  return Buffer.concat([hex(id), size, body]);
}
const picture = (value: number) => ({
  mimeType: "image/png",
  data: Buffer.alloc(40, value),
  type: "FrontCover" as const,
});
const attached = (value: number, ...more: Uint8Array[]) =>
  element(
    ATTACHED,
    element("4660", "image/png"),
    element(DATA, picture(value).data),
    element("46ae", Uint8Array.of(value)),
    ...more,
  );
const name = element(NAME, "cover.png");
const HALF = Uint8Array.of(0x42);
const recordingWith = (...files: Uint8Array[]) =>
  Buffer.concat([recording, element("1941a469", ...files)]);

const setTitle = (file: AudioFile) => file.setProperties({ title: ["T"] });

describe("files attached to a Matroska file", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (bytes: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(
        Uint8Array.from(bytes),
      );
    const edited = async (
      bytes: Uint8Array,
      edit: (file: AudioFile) => unknown,
    ) => {
      using file = await open(bytes);
      edit(file);
      expect(file.save()).toBe(true);
      return Buffer.from(file.getFileBuffer());
    };
    const read = async (bytes: Uint8Array) => {
      using file = await open(bytes);
      return {
        title: file.properties().title,
        pictures: file.getPictures().map(({ data }) => Buffer.from(data)),
      };
    };

    const DAMAGED = [
      ["the cover has no name", without(NAME, START), [], []],
      ["the cover has no data", without(DATA, START), [], []],
      ["the cover has an unknown ID", without(ATTACHED, START), [], []],
      ["the notes have no name", without(NAME, NOTES), [cover], [cover]],
    ] as const;
    for (const [where, bytes, shown, after] of DAMAGED) {
      it(`[${backend}] a title edit keeps all: ${where}`, async () => {
        expect((await read(bytes)).pictures).toStrictEqual(shown);
        const saved = await edited(bytes, setTitle);
        expect({
          ...(await read(saved)),
          holds: [saved.includes(cover), saved.includes(notes)],
        }).toStrictEqual({
          title: ["T"],
          pictures: after,
          holds: [true, true],
        });
      });

      it(`[${backend}] a new picture keeps all: ${where}`, async () => {
        const saved = await edited(bytes, (file) =>
          file.addPicture(picture(9)),
        );
        expect({
          pictures: (await read(saved)).pictures,
          holds: [saved.includes(cover), saved.includes(notes)],
        }).toStrictEqual({
          pictures: [...after, Buffer.from(picture(9).data)],
          holds: [true, true],
        });
      });
    }

    for (const [where, files] of [
      ["the first", [attached(1, name, HALF), attached(2, name)]],
      ["the last", [attached(1, name), attached(2, name, HALF)]],
    ] as const) {
      it(`[${backend}] a title edit keeps a file with half an element at its end: ${where}`, async () => {
        const saved = await edited(recordingWith(...files), setTitle);
        expect([
          (await read(saved)).title,
          saved.includes(picture(1).data),
          saved.includes(picture(2).data),
        ]).toStrictEqual([["T"], true, true]);
      });
    }

    it(`[${backend}] a picture with half an element at its end can be removed`, async () => {
      const saved = await edited(
        recordingWith(attached(1, name), attached(2, name, HALF)),
        (file) => {
          expect(file.getPictures()).toHaveLength(2);
          file.setPictures(file.getPictures().slice(0, 1));
        },
      );
      expect([
        saved.includes(picture(1).data),
        saved.includes(picture(2).data),
      ]).toStrictEqual([true, false]);
    });

    it(`[${backend}] a title edit leaves all bytes of the attachments`, async () => {
      const saved = await edited(source, (file) => {
        expect(file.getPictures()).toHaveLength(1);
        setTitle(file);
      });
      expect((await read(saved)).title).toStrictEqual(["T"]);
      expect(saved.includes(source.subarray(START, END))).toBe(true);
    });

    it(`[${backend}] a new cover leaves all bytes of another file`, async () => {
      const saved = await edited(source, (file) =>
        file.setPictures([picture(9)]),
      );
      expect((await read(saved)).pictures).toStrictEqual([
        Buffer.from(picture(9).data),
      ]);
      expect([
        saved.includes(source.subarray(NOTES, END)),
        saved.includes(cover),
      ]).toStrictEqual([true, false]);
    });

    it(`[${backend}] an edit of one picture keeps what TagLib does not read of another`, async () => {
      const referral = element("4675", "REFERRAL");
      const kept = attached(1, name, referral);
      const saved = await edited(
        recordingWith(kept, attached(2, name)),
        (file) => file.setPictures([file.getPictures()[0], picture(9)]),
      );
      expect(
        (await read(saved)).pictures.map(([first]) => first),
      ).toStrictEqual([1, 9]);
      expect(saved.includes(kept)).toBe(true);
    });

    it(`[${backend}] a cover with very many elements stays one cover`, async () => {
      const empty = Buffer.from("ec80".repeat(1100), "hex");
      // TagLib reads more elements in a longer file.
      const source = recordingWith(
        attached(1, name, empty),
        attached(2, name, Buffer.alloc(0)),
        element("ec", Buffer.alloc(60_000)),
      );
      const saved = await edited(await edited(source, setTitle), (file) =>
        file.setProperties({ title: ["U"] }),
      );
      expect(
        (await read(saved)).pictures.map(([first]) => first),
      ).toStrictEqual([1, 2]);
    });

    it(`[${backend}] a new description keeps a picture that cannot be read`, async () => {
      const saved = await edited(
        recordingWith(attached(1, name), attached(2)),
        (file) =>
          file.setPictures([{ ...file.getPictures()[0], description: "New" }]),
      );
      using file = await open(saved);
      expect(file.getPictures().map((each) => each.description)).toStrictEqual([
        "New",
      ]);
      expect(saved.includes(picture(2).data)).toBe(true);
    });

    // TagLib 2.3.2 changed the last byte of the part in front of a removed one, here the tags.
    // ffmpeg wrote this file; its cover, all zeros, has changed places with the tags.
    it(`[${backend}] a cover in front of the index goes without damage to what is before it`, async () => {
      const tagsIn = (bytes: Buffer) => {
        const start = bytes.lastIndexOf(hex("1254c367"));
        const size = bytes[start + 4] === 0x01 ? 8 : 1;
        const length = Number(
          BigInt.asUintN(
            size * 7,
            BigInt(`0x${bytes.toString("hex", start + 4, start + 4 + size)}`),
          ),
        );
        return bytes.toString("hex", start, start + 4 + size + length);
      };
      const titled = await edited(
        await readFile(`${FOLDER}/cover-in-front-of-index.mka`),
        setTitle,
      );
      const removed = await edited(titled, (file) => file.removePictures());
      expect(removed.length).toBeLessThan(10_000);
      expect(tagsIn(removed)).toBe(tagsIn(titled));
    });

    it(`[${backend}] pictures in another order keep their bytes`, async () => {
      const files = [1, 2, 3].map((value) => attached(value, name));
      const saved = await edited(recordingWith(...files), (file) =>
        file.setPictures(file.getPictures().reverse()),
      );
      expect(
        (await read(saved)).pictures.map(([first]) => first),
      ).toStrictEqual([3, 2, 1]);
      expect(files.map((each) => saved.includes(each))).toStrictEqual([
        true,
        true,
        true,
      ]);
    });

    for (const [how, remove] of [
      ["removePictures", (file: AudioFile) => file.removePictures()],
      ["setPictures", (file: AudioFile) => file.setPictures([])],
      [
        "a new one instead",
        (file: AudioFile) => file.setPictures([picture(9)]),
      ],
    ] as const) {
      it(`[${backend}] with all pictures goes one that cannot be read: ${how}`, async () => {
        const saved = await edited(
          recordingWith(attached(1, name), attached(2)),
          remove,
        );
        expect([
          saved.includes(picture(1).data),
          saved.includes(picture(2).data),
        ]).toStrictEqual([false, false]);
      });
    }
  }

  it("clearTags removes a picture that cannot be read with the others", async () => {
    const saved = await clearTags(
      Uint8Array.from(recordingWith(attached(1, name), attached(2))),
    );
    expect(Buffer.from(saved).includes(picture(2).data)).toBe(false);
  });
});
