/**
 * @fileoverview GitHub #28 (taglib-6ubi.3): the Embind picture path special-cased
 * only MPEG, MP4, FLAC and Ogg Vorbis. Every other format silently read `[]`
 * and dropped writes, while the WASI backend's generic `complexProperties`
 * handled them. These cases hold the format list to the generic path on both
 * backends: write a Front Cover, read it back through save/reopen, then remove
 * it and read the empty result. A second group covers the tag-union formats
 * whose only existing tag is ID3v1 — TagLib creates the modern tag lazily only
 * when no tag exists, so the boundary has to create it before a picture write
 * has anywhere to go.
 */

import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { PictureType } from "../src/types.ts";
import { readFileData } from "../src/utils/file.ts";
import { RED_PNG, TEST_PICTURES } from "./test-utils.ts";

const AIFF_PATH = "tests/test-files/aiff/kiss-snippet.aiff";

/**
 * The formats the old Embind switch fell through. The expected type is what
 * TagLib itself can represent: Matroska attachments carry no picture type, so
 * the read normalizes it to Other; every other format stores the requested
 * type. WavPack's APEv2 cover art likewise has no MIME type of its own, so the
 * assertions stay off MIME for the write round-trip.
 *
 * The DSF case reads TagLib's own test data, as the media-checksum tests do —
 * ffmpeg has no DSF muxer, so it cannot be generated here.
 */
const CASES: ReadonlyArray<readonly [string, string, PictureType]> = [
  ["WAV", "tests/test-files/wav/kiss-snippet.wav", "FrontCover"],
  ["Opus", "tests/test-files/opus/kiss-snippet.opus", "FrontCover"],
  ["Ogg FLAC", "tests/test-files/oga/kiss-snippet-flac.oga", "FrontCover"],
  ["AIFF", AIFF_PATH, "FrontCover"],
  ["ASF", "tests/test-files/wma/kiss-snippet.wma", "FrontCover"],
  ["WavPack", "tests/test-files/wv/kiss-snippet.wv", "FrontCover"],
  ["TTA", "tests/test-files/tta/kiss-snippet.tta", "FrontCover"],
  ["Matroska", "tests/test-files/matroska/kiss-snippet.mka", "Other"],
  ["DSF", "lib/taglib/tests/data/empty10ms.dsf", "FrontCover"],
];

/**
 * TagLib files that carry only an ID3v1 tag. Appending the 128-byte block in
 * the test reproduces the shape: TTA's tag union has no ID3v2 tag and
 * WavPack's has no APEv2 tag, so `setComplexProperties` returns false until the
 * boundary creates the modern tag. The base files are TagLib's own test data,
 * small and already exercised by the upstream suite.
 */
const ID3V1_ONLY: ReadonlyArray<readonly [string, string]> = [
  ["TTA", "lib/taglib/tests/data/empty.tta"],
  ["WavPack", "lib/taglib/tests/data/click.wv"],
];

/** Append a bare ID3v1 block to \a bytes. */
function withId3v1(bytes: Uint8Array): Uint8Array {
  const tagged = new Uint8Array(bytes.length + 128);
  tagged.set(bytes);
  tagged.set(new TextEncoder().encode("TAG"), bytes.length);
  return tagged;
}

async function readPictures(taglib: TagLib, bytes: Uint8Array) {
  const file = await taglib.open(bytes);
  try {
    return file.getPictures();
  } finally {
    file.dispose();
  }
}

async function encodeWithFrontCover(
  taglib: TagLib,
  bytes: Uint8Array,
): Promise<Uint8Array> {
  const file = await taglib.open(bytes);
  try {
    file.setPictures([TEST_PICTURES.frontCover]);
    expect(file.save()).toStrictEqual(true);
    return file.getFileBuffer();
  } finally {
    file.dispose();
  }
}

async function encodedAfterRemoval(
  taglib: TagLib,
  withCover: Uint8Array,
): Promise<Uint8Array> {
  const file = await taglib.open(withCover);
  try {
    file.removePictures();
    expect(file.save()).toStrictEqual(true);
    return file.getFileBuffer();
  } finally {
    file.dispose();
  }
}

for (const backend of ["wasi", "emscripten"] as const) {
  // WASI is the baseline for this group: it already used the generic
  // complexProperties path, so it cannot fail for the Embind dispatch defect.
  // The Emscripten instances are the ones that returned 0 pictures before the
  // fix.
  it(`[${backend}] pictures round-trip on the formats this test covers`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });

    for (const [label, path, expectedType] of CASES) {
      const withCover = await encodeWithFrontCover(
        taglib,
        await readFileData(path),
      );
      const pictures = await readPictures(taglib, withCover);

      expect(pictures.length, `${label}: picture count`).toStrictEqual(1);
      expect(pictures[0].data, `${label}: picture bytes`).toStrictEqual(
        RED_PNG,
      );
      expect(pictures[0].type, `${label}: picture type`).toStrictEqual(
        expectedType,
      );
      expect(
        pictures[0].description,
        `${label}: picture description`,
      ).toStrictEqual("Front cover");

      const cleared = await encodedAfterRemoval(taglib, withCover);
      expect(
        (await readPictures(taglib, cleared)).length,
        `${label}: pictures after removePictures`,
      ).toStrictEqual(0);
    }
  });

  it(`[${backend}] reads the APIC an external writer embedded in AIFF`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const pictures = await readPictures(
      taglib,
      new Uint8Array(readFileSync(AIFF_PATH)),
    );

    expect(pictures.length).toStrictEqual(1);
    expect(pictures[0].type).toStrictEqual("Other");
    expect(pictures[0].mimeType).toStrictEqual("image/png");
    expect(pictures[0].data).toStrictEqual(RED_PNG);
  });

  it(`[${backend}] creates the modern tag for ID3v1-only TTA and WavPack`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });

    for (const [label, path] of ID3V1_ONLY) {
      const base = withId3v1(new Uint8Array(readFileSync(path)));
      const withCover = await encodeWithFrontCover(taglib, base);
      const pictures = await readPictures(taglib, withCover);

      expect(pictures.length, `${label}: picture count`).toStrictEqual(1);
      expect(pictures[0].data, `${label}: picture bytes`).toStrictEqual(
        RED_PNG,
      );
      expect(pictures[0].type, `${label}: picture type`).toStrictEqual(
        "FrontCover",
      );
    }
  });

  it(`[${backend}] removePictures leaves no covr atom on an M4A without cover art`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(
      await readFileData("tests/test-files/mp4/kiss-snippet.m4a"),
    );
    try {
      expect(file.getPictures().length, "precondition: no cover").toStrictEqual(
        0,
      );
      file.removePictures();
      expect(file.save()).toStrictEqual(true);
      const cleared = file.getFileBuffer();

      const clearedText = new TextDecoder("latin1").decode(cleared);
      expect(clearedText.includes("covr"), "empty covr residue").toBe(false);
      expect((await readPictures(taglib, cleared)).length).toStrictEqual(0);
    } finally {
      file.dispose();
    }
  });
}
