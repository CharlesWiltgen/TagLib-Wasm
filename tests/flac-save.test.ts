/**
 * @fileoverview A FLAC save keeps what the file and the edit say. TagLib's own fills a
 * new Vorbis comment from the other tags, field by field as short text and numbers, and
 * drops a block over 16 MB without a word.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { isTagLibError } from "../src/errors.ts";
import { TagLib } from "../src/taglib.ts";
import type { PropertyMap } from "../src/types.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const noTags = resolve(
  import.meta.dirname,
  "../lib/taglib/tests/data/no-tags.flac",
);
const latin1 = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));
const LONG = "A title that has more than thirty characters";

/** An ID3v2.4 tag with these text frames. */
function id3v2(texts: Record<string, string>): Uint8Array {
  const frames = Object.entries(texts).map(([id, text]) =>
    Buffer.concat([
      latin1(id),
      new Uint8Array([0, 0, 0, text.length + 1, 0, 0, 3]),
      latin1(text),
    ]),
  );
  const body = Buffer.concat(frames);
  const size = [body.length >> 7, body.length & 0x7f];
  return Buffer.concat([
    latin1("ID3"),
    new Uint8Array([4, 0, 0, 0, 0, ...size]),
    body,
  ]);
}

function id3v1(title: string, year: string, track: number): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(latin1("TAG"));
  tag.set(latin1(title.slice(0, 30)), 3);
  tag.set(latin1(year), 93);
  tag[126] = track;
  tag[127] = 255;
  return tag;
}

for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] saving a FLAC`, () => {
    const open = async (bytes: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(bytes);
    const edited = async (source: Uint8Array, edit: PropertyMap) => {
      const file = await open(source);
      const before = file.properties();
      const { notStored } = file.setProperties(edit);
      file.save();
      const saved = await open(file.getFileBuffer().slice());
      const after = saved.properties();
      const title = saved.getProperty("title");
      file.dispose();
      saved.dispose();
      return { before, notStored, after, title };
    };

    it("gives a new Vorbis comment only the edited field", async () => {
      const source = Buffer.concat([
        id3v2({ TIT2: LONG, TDRC: "1999-05-06", TRCK: "3/12" }),
        await readFile(noTags),
        id3v1(LONG, "1999", 3),
      ]);
      const { before, notStored, after } = await edited(source, {
        composer: ["C"],
      });
      expect(before.title).toStrictEqual([LONG]);
      expect(notStored).toStrictEqual([]);
      expect(after).toStrictEqual({ ...before, composer: ["C"] });
    });

    it("keeps a number and a date that are no plain numbers", async () => {
      const edit = { trackNumber: ["A1"], date: ["Spring 1999"], title: ["T"] };
      const { notStored, after } = await edited(await readFile(noTags), edit);
      expect({ notStored, after }).toStrictEqual({
        notStored: [],
        after: edit,
      });
    });

    it("refuses a block that a FLAC cannot hold, and changes nothing", async () => {
      const source = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const big = new Uint8Array(17_000_000);
      const seen = [];
      for (const edit of ["lyrics", "picture"] as const) {
        const file = await open(source.slice());
        if (edit === "lyrics") {
          file.setProperties({ lyrics: ["L".repeat(16_777_300)] });
        } else {
          file.setPictures([
            { mimeType: "image/png", data: big, type: "FrontCover" },
          ]);
        }
        let error: unknown;
        try {
          file.save();
        } catch (thrown) {
          error = thrown;
        }
        const usable = file.isValid();
        // Without the large value, the same file saves.
        if (edit === "lyrics") file.setProperties({ lyrics: [] });
        else file.setPictures([]);
        file.save();
        const saved = await open(file.getFileBuffer().slice());
        seen.push([
          isTagLibError(error) && error.message.includes("16 MB"),
          usable,
          saved.getProperty("title"),
        ]);
        saved.dispose();
        file.dispose();
      }
      expect(seen).toStrictEqual(Array(2).fill([true, true, ["Kiss"]]));
    });

    it("refuses a FLAC in Ogg whose pictures do not fit, and keeps them", async () => {
      const file = await open(
        new Uint8Array(
          await readFile("tests/test-files/oga/kiss-snippet-flac.oga"),
        ),
      );
      const picture = (type: "FrontCover" | "BackCover", size: number) => ({
        mimeType: "image/png",
        data: new Uint8Array(size).fill(7),
        type,
      });
      file.setPictures([picture("FrontCover", 100)]);
      file.save();
      file.addPicture(picture("BackCover", 13_000_000));
      const sizes = () => file.getPictures().map(({ data }) => data.length);
      expect(() => file.save()).toThrow(
        /^flac-block-too-large: The save was refused: .* 16 MB/,
      );
      expect(sizes()).toStrictEqual([100, 13_000_000]);

      file.setPictures([picture("FrontCover", 100)]);
      file.save();
      const saved = await open(file.getFileBuffer().slice());
      expect(saved.getPictures().map(({ data }) => data.length)).toStrictEqual([
        100,
      ]);
      saved.dispose();
      file.dispose();
    });
  });
}
