/**
 * @fileoverview taglib-3ji2: fidelity edges after the generic picture move.
 *
 * - `image/jpg` (and any case spelling) is normalized to the canonical
 *   `image/jpeg` before it reaches TagLib. MP4 stores the format as an enum
 *   and maps only the exact string, so the alias used to save as
 *   `CoverArt::Unknown` and read back as `"image/"`.
 * - Tracker formats have no picture-capable tag. A non-empty picture write is
 *   rejected with a `MetadataError` instead of reporting a successful write
 *   that stored nothing. Emscripten applies writes immediately and throws from
 *   `setPictures`; WASI stages writes, so the same error surfaces from
 *   `save()`. An empty list is never an error — there is nothing to store.
 * - APEv2 stores one front and one back cover. `addPicture` on WavPack adds to
 *   the same slot when the type is already occupied: the new picture replaces
 *   the old one and the other slot survives. This is the documented contract,
 *   not a hidden loss.
 * - Matroska pictures are attachments. Rewriting the attachment list through
 *   `addPicture` regenerates attachment filenames/UIDs (not part of `Picture`),
 *   but every picture's bytes survive.
 *
 * Reads are asserted only after reopening the saved bytes. Before `save()`,
 * WASI reports the staged list while Emscripten reports TagLib's normalized
 * view (APEv2 has no MIME field, Matroska attachments have no picture type),
 * so pre-save MIME/type is not contractual.
 */

import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { MetadataError } from "../src/errors.ts";
import { TagLib } from "../src/taglib.ts";
import type { Picture } from "../src/types.ts";
import { readFileData } from "../src/utils/file.ts";
import { BLUE_JPEG, RED_PNG, TEST_PICTURES } from "./test-utils.ts";

const TRACKERS: ReadonlyArray<readonly [string, string]> = [
  ["MOD", "lib/taglib/tests/data/test.mod"],
  ["S3M", "lib/taglib/tests/data/test.s3m"],
  ["XM", "lib/taglib/tests/data/test.xm"],
  ["IT", "lib/taglib/tests/data/test.it"],
  ["SHN", "lib/taglib/tests/data/2sec-silence.shn"],
];

/** A third image whose bytes differ from both shared test pictures. */
const THIRD_PNG = new Uint8Array([...RED_PNG, 0x00]);

async function reread(taglib: TagLib, bytes: Uint8Array): Promise<Picture[]> {
  const file = await taglib.open(bytes);
  try {
    return file.getPictures();
  } finally {
    file.dispose();
  }
}

/** Seed the picture list, save, and return the saved bytes. */
async function seedPictures(
  taglib: TagLib,
  bytes: Uint8Array,
  pictures: Picture[],
): Promise<Uint8Array> {
  const file = await taglib.open(bytes);
  try {
    file.setPictures(pictures);
    expect(file.save()).toStrictEqual(true);
    return file.getFileBuffer();
  } finally {
    file.dispose();
  }
}

/** Add one picture, save, and return the saved bytes. */
async function addAndSave(
  taglib: TagLib,
  bytes: Uint8Array,
  picture: Picture,
): Promise<Uint8Array> {
  const file = await taglib.open(bytes);
  try {
    file.addPicture(picture);
    expect(file.save()).toStrictEqual(true);
    return file.getFileBuffer();
  } finally {
    file.dispose();
  }
}

for (const backend of ["wasi", "emscripten"] as const) {
  it(`[${backend}] normalizes image/jpg to image/jpeg on MP4`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const base = await readFileData("tests/test-files/mp4/kiss-snippet.m4a");

    for (const spelling of ["image/jpg", "image/JPEG"]) {
      const file = await taglib.open(base);
      let saved: Uint8Array;
      try {
        file.setPictures([{ ...TEST_PICTURES.backCover, mimeType: spelling }]);
        expect(file.save(), `${spelling}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const pictures = await reread(taglib, saved);
      expect(pictures.length, `${spelling}: picture count`).toStrictEqual(1);
      expect(pictures[0].mimeType, `${spelling}: stored MIME`).toStrictEqual(
        "image/jpeg",
      );
      expect(pictures[0].data, `${spelling}: picture bytes`).toStrictEqual(
        BLUE_JPEG,
      );
    }
  });

  it(`[${backend}] rejects picture writes on tracker formats`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });

    for (const [label, path] of TRACKERS) {
      const bytes = new Uint8Array(readFileSync(path));
      const file = await taglib.open(bytes);
      try {
        expect(file.getPictures(), `${label}: no pictures`).toStrictEqual([]);

        if (backend === "emscripten") {
          // Writes apply immediately, so the unsupported format is detectable
          // at the call.
          expect(
            () => file.setPictures([TEST_PICTURES.frontCover]),
            `${label}: setPictures`,
          ).toThrow(MetadataError);
        } else {
          // Writes are staged; the boundary rejects them at save.
          file.setPictures([TEST_PICTURES.frontCover]);
          expect(() => file.save(), `${label}: save`).toThrow(MetadataError);
        }

        // An empty list has nothing to store and must stay a no-op success.
        // SHN has no writable tag at all, so its bare save already fails for
        // a reason unrelated to pictures; the picture channel is still a
        // no-op there.
        file.removePictures();
        if (label !== "SHN") {
          expect(file.save(), `${label}: clear`).toStrictEqual(true);
        }
      } finally {
        file.dispose();
      }
    }
  });

  it(`[${backend}] APEv2 addPicture replaces the occupied slot`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const seeded = await seedPictures(
      taglib,
      await readFileData("tests/test-files/wv/kiss-snippet.wv"),
      [TEST_PICTURES.frontCover, TEST_PICTURES.backCover],
    );

    const added = await addAndSave(taglib, seeded, {
      ...TEST_PICTURES.frontCover,
      data: THIRD_PNG,
      description: "Replacement front",
    });
    const pictures = await reread(taglib, added);

    expect(pictures.length, "slot count").toStrictEqual(2);
    const front = pictures.find((pic) => pic.type === "FrontCover");
    const back = pictures.find((pic) => pic.type === "BackCover");
    expect(front?.data, "front replaced").toStrictEqual(THIRD_PNG);
    expect(front?.description, "front description").toStrictEqual(
      "Replacement front",
    );
    expect(back?.data, "back preserved").toStrictEqual(BLUE_JPEG);
  });

  it(`[${backend}] Matroska addPicture preserves every picture`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const seeded = await seedPictures(
      taglib,
      await readFileData("tests/test-files/matroska/kiss-snippet.mka"),
      [TEST_PICTURES.frontCover, TEST_PICTURES.backCover],
    );

    const added = await addAndSave(taglib, seeded, {
      ...TEST_PICTURES.frontCover,
      data: THIRD_PNG,
      type: "Media",
    });
    const pictures = await reread(taglib, added);

    expect(pictures.length, "attachment count").toStrictEqual(3);
    const signatures = pictures
      .map((pic) => Array.from(pic.data).join(","))
      .sort();
    const expected = [RED_PNG, BLUE_JPEG, THIRD_PNG]
      .map((data) => Array.from(data).join(","))
      .sort();
    expect(signatures, "every picture bytes").toStrictEqual(expected);
  });
}
