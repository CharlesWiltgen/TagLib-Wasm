/**
 * @fileoverview Data that is no Uint8Array is refused before it reaches a tag. An
 * ArrayBuffer, which `arrayBuffer()` of a response gives, was stored as an empty picture
 * in place of the cover.
 */
import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { TagLib } from "../src/index.ts";
import type { AudioFile, Picture } from "../src/index.ts";
import { applyCoverArt } from "../src/simple/index.ts";
import { replaceAudioFilePictureByType } from "../src/taglib/audio-file-surface.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const OLD = new Uint8Array(900).fill(1);
const WRONG: Record<string, unknown> = {
  ArrayBuffer: new Uint8Array(500).buffer,
  DataView: new DataView(new ArrayBuffer(3)),
  array: [1, 2, 3],
  string: "abc",
  undefined,
  null: null,
};

const picture = (data: unknown): Picture => ({
  mimeType: "image/png",
  data: data as Uint8Array,
  type: "FrontCover",
  description: "",
});
const covers = (file: AudioFile) => file.getPictures().map(({ data }) => data);

describe("bytes of a wrong type", () => {
  for (const backend of BACKENDS) {
    for (const format of ["mp3", "flac", "m4a"] as const) {
      it(`[${backend}] ${format}: leave the cover as it was`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        using file = await tl.open(
          new Uint8Array(await readFile(FIXTURE_PATH[format])),
        );
        file.setPictures([picture(OLD)]);
        for (const data of Object.values(WRONG)) {
          const wrong = picture(data);
          for (const write of [
            () => file.setPictures([picture(OLD), wrong]),
            () => file.addPicture(wrong),
            () => replaceAudioFilePictureByType(file, wrong),
          ]) {
            expectThrows(write, "INVALID_ARGUMENT", "Uint8Array");
          }
        }
        file.save();
        using saved = await tl.open(file.getFileBuffer());
        expect(covers(saved)).toStrictEqual([OLD]);
      });
    }

    it(`[${backend}] an empty picture is taken only where the file has it already`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      const empty = picture(new Uint8Array(0));
      const writes = [
        () => file.setPictures([picture(OLD), empty]),
        () => file.addPicture(empty),
        () => replaceAudioFilePictureByType(file, empty),
      ];
      file.setPictures([picture(OLD)]);
      for (const write of writes) {
        expectThrows(write, "INVALID_ARGUMENT", "has no data");
      }
      expect(covers(file)).toStrictEqual([OLD]);

      const { handle } = file as unknown as {
        handle: { setPictures(pictures: unknown[]): void };
      };
      handle.setPictures([{ ...empty, type: 3 }]);
      file.setPictures([...file.getPictures(), picture(OLD)]);
      expect(covers(file)).toStrictEqual([empty.data, OLD]);
    });

    it(`[${backend}] a picture without a MIME type says so`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      const { mimeType: _, ...rest } = picture(OLD);
      expectThrows(
        () => file.setPictures([rest as Picture]),
        "INVALID_ARGUMENT",
        "picture mime type",
      );
    });

    it(`[${backend}] are refused in ID3v2 frames and bext data too`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using mp3 = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      using wav = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.wav)),
      );
      const buffer = new ArrayBuffer(700) as unknown as Uint8Array;
      expectThrows(
        () => mp3.setId3v2Frames("PRIV", [buffer]),
        "INVALID_ARGUMENT",
        "Uint8Array",
      );
      expectThrows(
        () => wav.setBextData(buffer),
        "INVALID_ARGUMENT",
        "Uint8Array",
      );
      expect([mp3.getId3v2Frames("PRIV"), wav.getBextData()]).toStrictEqual([
        [],
        undefined,
      ]);
    });

    it(`[${backend}] a Uint8Array of another realm is one`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      const elsewhere = (values: string) =>
        runInNewContext(`new Uint8Array(${values})`) as Uint8Array;
      file.setPictures([picture(elsewhere("[1, 2, 3]"))]);
      file.setId3v2Frames("PRIV", [elsewhere("[97, 0, 5]")]);
      expect([
        covers(file),
        file.getId3v2Frames("PRIV").map(({ data }) => data),
      ]).toStrictEqual([
        [new Uint8Array([1, 2, 3])],
        [new Uint8Array([97, 0, 5])],
      ]);
    });
  }

  it("applyCoverArt() refuses them", async () => {
    const bytes = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    await expectRejects(
      () =>
        applyCoverArt(
          bytes,
          new ArrayBuffer(9) as unknown as Uint8Array,
          "image/png",
        ),
      "INVALID_ARGUMENT",
      "Uint8Array",
    );
  });

  it("[wasi] a picture list that the C++ code cannot read leaves nothing to save", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    using file = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
    );
    const { handle } = file as unknown as {
      handle: { setPictures(pictures: unknown[]): void };
    };
    const raw = (data: unknown) => ({ ...picture(data), type: 3 });
    expectThrows(
      () => handle.setPictures([raw(new Uint8Array(5)), raw("text")]),
      "INTERNAL",
    );
    expect(file.isValid()).toBe(false);
    expectThrows(() => file.save(), "HANDLE_INVALIDATED");
  });
});
