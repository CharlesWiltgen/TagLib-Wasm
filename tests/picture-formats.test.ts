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
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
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

/** The packets of an Ogg file with one stream. */
function oggPackets(bytes: Uint8Array): Buffer[] {
  const packets: Buffer[] = [];
  let parts: Uint8Array[] = [];
  for (let page = 0; page < bytes.length;) {
    const sizes = bytes.subarray(page + 27, page + 27 + bytes[page + 26]);
    let at = page + 27 + sizes.length;
    for (const size of sizes) {
      parts.push(bytes.subarray(at, at + size));
      at += size;
      if (size < 255) {
        packets.push(Buffer.concat(parts));
        parts = [];
      }
    }
    page = at;
  }
  return packets;
}

// Made with `flac --ogg --no-padding --picture=... --picture=...` (flac 1.5.0): a front
// cover (PNG) and a back cover (JPEG) in picture blocks, the last two before the audio.
for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] picture blocks of an Ogg FLAC`, () => {
    const COMMENT = 1;
    const FRONT = 2;
    const BACK = 3;
    const SOURCE = new Uint8Array(
      readFileSync("tests/test-files/oga/flac-picture-blocks.oga"),
    );
    /** The image, which ends the block, of so many bytes. */
    const imageOf = (packet: number, size: number) =>
      new Uint8Array(oggPackets(SOURCE)[packet].subarray(-size));
    const front = {
      type: "FrontCover",
      mimeType: "image/png",
      description: "Front",
      data: imageOf(FRONT, 120),
    };
    const back = {
      type: "BackCover",
      mimeType: "image/jpeg",
      description: "",
      data: imageOf(BACK, 248),
    };
    const added = { ...TEST_PICTURES.frontCover, data: RED_PNG };
    /** What `edit` leaves: the pictures, and which packets are as they were. */
    const after = async (edit: (file: AudioFile) => void) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using file = await tl.open(SOURCE.slice());
      edit(file);
      file.save();
      const saved = file.getFileBuffer();
      const before = oggPackets(SOURCE);
      const now = oggPackets(saved);
      using reopened = await tl.open(saved);
      return {
        title: reopened.tag().title,
        pictures: reopened.getPictures(),
        changed: before.flatMap((packet, i) =>
          packet.equals(now[i]) ? [] : [i],
        ),
        more: now.length - before.length,
        blocks: now.slice(FRONT, BACK + 1).map((packet) => packet[0]),
        blockSizes: now.slice(FRONT, BACK + 1).map((packet) => packet.length),
      };
    };
    const sizes = oggPackets(SOURCE)
      .slice(FRONT, BACK + 1)
      .map((packet) => packet.length);

    it("are shown, and an edit of the title keeps their bytes", async () => {
      expect(
        await after((file) => file.setProperty("title", "New")),
      ).toStrictEqual({
        title: "New",
        pictures: [front, back],
        changed: [COMMENT],
        more: 0,
        blocks: [6, 0x86],
        blockSizes: sizes,
      });
    });

    it("stay as they are when what was read is written", async () => {
      expect(
        (await after((file) => file.setPictures(file.getPictures()))).changed,
      ).toStrictEqual([]);
    });

    it("go with removePictures(), and the last block stays the last", async () => {
      expect(await after((file) => file.removePictures())).toStrictEqual({
        title: "Made",
        pictures: [],
        changed: [FRONT, BACK],
        more: 0,
        blocks: [1, 0x81],
        blockSizes: [4, 4],
      });
    });

    it("give way to a new picture of their type only", async () => {
      const result = await after((file) =>
        file.setPictures([added, file.getPictures()[1]]),
      );
      expect([result.pictures, result.changed, result.blocks]).toStrictEqual([
        [added, back],
        [COMMENT, FRONT],
        [1, 0x86],
      ]);
    });

    it("are not hidden by a picture that is added", async () => {
      const result = await after((file) => file.addPicture(added));
      expect([result.pictures, result.changed]).toStrictEqual([
        [front, added, back],
        [COMMENT, FRONT],
      ]);
    });
  });

  // APEv2 has no field for it.
  it.each([
    "tests/test-files/wv/kiss-snippet.wv",
    "lib/taglib/tests/data/mac-399.ape",
    "lib/taglib/tests/data/click.mpc",
  ])(
    `[${backend}] shows the type of a cover by its bytes: %s`,
    async (path) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const types = async (data: Uint8Array) => {
        using file = await tl.open({
          name: path,
          data: new Uint8Array(readFileSync(path)),
        });
        file.setPictures([{ ...TEST_PICTURES.frontCover, data }]);
        file.save();
        using saved = await tl.open({ name: path, data: file.getFileBuffer() });
        return saved.getPictures().map((picture) => picture.mimeType);
      };
      expect([
        await types(RED_PNG),
        await types(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 1])),
        await types(new TextEncoder().encode("no image")),
      ]).toStrictEqual([
        ["image/png"],
        ["image/jpeg"],
        ["application/octet-stream"],
      ]);
    },
  );
}
