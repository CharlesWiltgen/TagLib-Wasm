/**
 * @fileoverview taglib-3ji2: fidelity edges after the generic picture move.
 *
 * - `image/jpg` (and any case spelling) is normalized to the canonical
 *   `image/jpeg` before it reaches TagLib. MP4 stores the format as an enum
 *   and maps only the exact string, so the alias used to save as
 *   `CoverArt::Unknown` and read back as `"image/"`.
 * - Tracker formats have no picture-capable tag. A non-empty picture write is
 *   rejected with `UnsupportedFormatError` at the call on both backends (the
 *   public surface knows the format before any backend staging), instead of
 *   reporting a write that stored nothing. An empty list is never an error —
 *   there is nothing to store.
 * - APEv2 stores one front and one back cover. A FrontCover wins the front
 *   slot; otherwise the first non-back picture is kept, and extras are
 *   discarded. Back covers are first-wins. `addPicture(FrontCover)` replaces
 *   the front slot; a BackCover or other type fills its slot only when empty.
 * - Matroska pictures are attachments; `addPicture` appends a new attachment
 *   and leaves existing attachments (filename/UID included) untouched.
 *
 * Reads are asserted only after reopening the saved bytes. Before `save()`,
 * WASI reports the staged list while Emscripten reports TagLib's normalized
 * view (APEv2 has no MIME field, Matroska attachments have no picture type),
 * so pre-save MIME/type is not contractual.
 */

import { withCode } from "./_assert-helpers.ts";
import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { UnsupportedFormatError } from "../src/errors.ts";
import { TagLib } from "../src/taglib.ts";
import { replaceAudioFilePictureByType } from "../src/taglib/audio-file-surface.ts";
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

const enc = new TextEncoder();

function containsBytes(hay: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function u32le(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

/** Append an APEv2 tag of binary items, each a key and its value. */
function withApeItems(
  bytes: Uint8Array,
  items: [string, Uint8Array][],
): Uint8Array {
  const body = cat(
    ...items.map(([key, value]) =>
      cat(
        u32le(value.length),
        u32le(2), // binary item
        enc.encode(key),
        new Uint8Array([0]),
        value,
      ),
    ),
  );
  const footer = new Uint8Array(32);
  footer.set(enc.encode("APETAGEX"), 0);
  const view = new DataView(footer.buffer);
  view.setUint32(8, 2000, true);
  view.setUint32(12, body.length + footer.length, true);
  view.setUint32(16, items.length, true);
  return cat(bytes, body, footer);
}

/** Append an APEv2 tag with one binary front-cover item. */
function withApeFrontCover(bytes: Uint8Array, data: Uint8Array): Uint8Array {
  return withApeItems(bytes, [
    [
      "Cover Art (Front)",
      cat(enc.encode("Ape Front"), new Uint8Array([0]), data),
    ],
  ]);
}

/** The binary payload of the APEv2 "Cover Art (Front)" item, if present. */
function apeFrontCoverBinary(bytes: Uint8Array): Uint8Array | undefined {
  let end = bytes.length;
  if (
    end >= 128 &&
    new TextDecoder().decode(bytes.subarray(end - 128, end - 125)) === "TAG"
  ) {
    end -= 128;
  }
  if (end < 32) return undefined;
  const footer = bytes.subarray(end - 32, end);
  if (new TextDecoder().decode(footer.subarray(0, 8)) !== "APETAGEX") {
    return undefined;
  }
  const view = new DataView(
    footer.buffer,
    footer.byteOffset,
    footer.byteLength,
  );
  const tagSize = view.getUint32(12, true);
  const count = view.getUint32(16, true);
  let at = end - tagSize;
  const itemsEnd = end - 32;
  for (let i = 0; i < count && at < itemsEnd; i++) {
    const itemView = new DataView(
      bytes.buffer,
      bytes.byteOffset + at,
      bytes.byteLength - at,
    );
    const valueLength = itemView.getUint32(0, true);
    const flags = itemView.getUint32(4, true);
    const keyEnd = bytes.indexOf(0, at + 8);
    const key = new TextDecoder().decode(bytes.subarray(at + 8, keyEnd));
    const valueStart = keyEnd + 1;
    const value = bytes.subarray(valueStart, valueStart + valueLength);
    if (key.toUpperCase() === "COVER ART (FRONT)" && (flags & 6) === 2) {
      return value;
    }
    at = valueStart + valueLength;
  }
  return undefined;
}

function u32(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

interface FlacPictureBlock {
  readonly type: number;
  readonly mimeType: string;
  readonly description: string;
  readonly width: number;
  readonly height: number;
  readonly colorDepth: number;
  readonly numColors: number;
  readonly data: Uint8Array;
}

/** Parse every METADATA_BLOCK_PICTURE from saved FLAC bytes. */
function flacPictureBlocks(bytes: Uint8Array): FlacPictureBlock[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const blocks: FlacPictureBlock[] = [];
  let pos = 4; // after "fLaC"
  while (pos + 4 <= bytes.length) {
    const header = bytes[pos];
    const type = header & 0x7f;
    const last = (header & 0x80) !== 0;
    const length =
      (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const start = pos + 4;
    const end = start + length;
    if (end > bytes.length) break;
    if (type === 6) {
      let at = start;
      const next = () => {
        const value = view.getUint32(at);
        at += 4;
        return value;
      };
      const pictureType = next();
      const mimeLength = next();
      const mimeType = decoder.decode(bytes.subarray(at, at + mimeLength));
      at += mimeLength;
      const descriptionLength = next();
      const description = decoder.decode(
        bytes.subarray(at, at + descriptionLength),
      );
      at += descriptionLength;
      const width = next();
      const height = next();
      const colorDepth = next();
      const numColors = next();
      const dataLength = next();
      blocks.push({
        type: pictureType,
        mimeType,
        description,
        width,
        height,
        colorDepth,
        numColors,
        data: bytes.slice(at, at + dataLength),
      });
    }
    pos = end;
    if (last) break;
  }
  return blocks;
}

/** Insert a FLAC PICTURE block with explicit geometry and palette fields. */
function flacWithGeometryPicture(flac: Uint8Array): Uint8Array {
  const mime = new TextEncoder().encode("image/png");
  const description = new TextEncoder().encode("Preserved cover");
  const body = cat(
    u32(3),
    u32(mime.length),
    mime,
    u32(description.length),
    description,
    u32(600),
    u32(400),
    u32(24),
    u32(256),
    u32(RED_PNG.length),
    RED_PNG,
  );
  const header = new Uint8Array([
    6,
    (body.length >>> 16) & 0xff,
    (body.length >>> 8) & 0xff,
    body.length & 0xff,
  ]);
  const streamInfoEnd = 4 + 4 + 34;
  return cat(
    flac.subarray(0, streamInfoEnd),
    header,
    body,
    flac.subarray(streamInfoEnd),
  );
}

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

  it(`[${backend}] preserves long picture MIME and description values`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    // Over both WASI read caps (MIME 256, description 1024) and past the
    // requested 64 KiB description floor. The MIME is 308 bytes:
    // "image/x-" plus 300.
    const longMime = `image/x-${"a".repeat(300)}`;
    const longDescription = "d".repeat(70_000);

    const file = await taglib.open(
      await readFileData("tests/test-files/flac/kiss-snippet.flac"),
    );
    let saved: Uint8Array;
    try {
      file.setPictures([
        {
          ...TEST_PICTURES.frontCover,
          mimeType: longMime,
          description: longDescription,
        },
      ]);
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }

    const pictures = await reread(taglib, saved);
    expect(pictures.length).toStrictEqual(1);
    expect(pictures[0].mimeType).toStrictEqual(longMime);
    expect(pictures[0].description).toStrictEqual(longDescription);
  });

  it(`[${backend}] rejects picture writes on tracker formats`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });

    for (const [label, path] of TRACKERS) {
      const bytes = new Uint8Array(readFileSync(path));
      const file = await taglib.open({
        name: path.split("/").pop()!,
        data: bytes,
      });
      try {
        expect(file.getPictures(), `${label}: no pictures`).toStrictEqual([]);

        // The format check is in the public surface, so both backends reject
        // the same call without staging a write that a later save cannot
        // clear.
        expect(
          () => file.setPictures([TEST_PICTURES.frontCover]),
          `${label}: setPictures`,
        ).toThrow(withCode("UNSUPPORTED_OPERATION"));
        expect(
          () => file.addPicture(TEST_PICTURES.frontCover),
          `${label}: addPicture`,
        ).toThrow(withCode("UNSUPPORTED_OPERATION"));
        expect(
          file.getPictures(),
          `${label}: nothing staged by the rejected calls`,
        ).toStrictEqual([]);

        // Nothing to remove is no edit and no error, also in SHN, which has no
        // writable tag: the save has nothing to write.
        file.removePictures();
        expect(
          () => file.setPictures([]),
          `${label}: empty setPictures`,
        ).not.toThrow();
        expect(file.save(), `${label}: clear`).toStrictEqual(true);
      } finally {
        file.dispose();
      }
    }
  });

  it(`[${backend}] APEv2 addPicture follows the front/back slot rules`, async () => {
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

    // Back covers are first-wins: an added BackCover cannot displace the
    // existing one, so it is discarded.
    const addedBack = await addAndSave(taglib, seeded, {
      ...TEST_PICTURES.backCover,
      data: THIRD_PNG,
      description: "Replacement back",
    });
    const afterBack = await reread(taglib, addedBack);
    expect(
      afterBack.find((pic) => pic.type === "FrontCover")?.data,
      "back add: front preserved",
    ).toStrictEqual(RED_PNG);
    expect(
      afterBack.find((pic) => pic.type === "BackCover")?.data,
      "back add: existing back wins",
    ).toStrictEqual(BLUE_JPEG);
  });

  it(`[${backend}] APEv2 folds other picture types into the front slot`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const seeded = await seedPictures(
      taglib,
      await readFileData("tests/test-files/wv/kiss-snippet.wv"),
      [TEST_PICTURES.frontCover, TEST_PICTURES.backCover],
    );

    // Media is not representable in APEv2: it competes for the front slot and
    // loses to the existing FrontCover, leaving front + back unchanged.
    const added = await addAndSave(taglib, seeded, {
      ...TEST_PICTURES.frontCover,
      data: THIRD_PNG,
      type: "Media",
    });
    const afterAdd = await reread(taglib, added);
    expect(afterAdd.length, "add Media: slot count").toStrictEqual(2);
    expect(
      afterAdd.find((pic) => pic.type === "FrontCover")?.data,
      "add Media: front unchanged",
    ).toStrictEqual(RED_PNG);
    expect(
      afterAdd.find((pic) => pic.type === "BackCover")?.data,
      "add Media: back unchanged",
    ).toStrictEqual(BLUE_JPEG);

    // With no FrontCover, the first non-back picture takes the front slot and
    // the rest are discarded.
    const replaced = await seedPictures(taglib, seeded, [
      { ...TEST_PICTURES.frontCover, data: THIRD_PNG, type: "Artist" },
      { ...TEST_PICTURES.frontCover, data: RED_PNG, type: "Media" },
    ]);
    const afterReplace = await reread(taglib, replaced);
    expect(afterReplace.length, "set types: slot count").toStrictEqual(1);
    expect(afterReplace[0].type, "set types: slot type").toStrictEqual(
      "FrontCover",
    );
    expect(
      afterReplace[0].data,
      "set types: first non-back wins",
    ).toStrictEqual(THIRD_PNG);
  });

  it(`[${backend}] FLAC addPicture preserves existing picture geometry`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const seed = flacWithGeometryPicture(
      new Uint8Array(readFileSync("tests/test-files/flac/kiss-snippet.flac")),
    );
    const before = flacPictureBlocks(seed);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({
      type: 3,
      mimeType: "image/png",
      description: "Preserved cover",
      width: 600,
      height: 400,
      colorDepth: 24,
      numColors: 256,
    });

    const saved = await addAndSave(taglib, seed, TEST_PICTURES.frontCover);
    const after = flacPictureBlocks(saved);
    expect(after, "both pictures present").toHaveLength(2);
    const preserved = after.find((p) => p.description === "Preserved cover");
    expect(
      preserved,
      "existing picture block preserved verbatim",
    ).toStrictEqual(before[0]);
    const added = after.find(
      (p) => p.description === TEST_PICTURES.frontCover.description,
    );
    expect(added?.mimeType).toStrictEqual("image/png");
    expect(added?.data).toStrictEqual(TEST_PICTURES.frontCover.data);
  });

  it(`[${backend}] addPicture appends beside a raw APIC UnknownFrame`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const seed = await readFileData("tests/test-files/mp3/kiss-snippet.mp3");
    const rawApic = new Uint8Array([
      0x03, // UTF-8
      ...enc.encode("image/png"),
      0x00, // mime terminator
      0x03, // front cover
      0x00, // empty description
      ...RED_PNG,
    ]);
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.setId3v2Frames("APIC", [rawApic]);
      file.addPicture(TEST_PICTURES.frontCover);
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      containsBytes(saved, rawApic),
      `${backend}: raw APIC bytes kept`,
    ).toBe(true);
    const reopened = await taglib.open(saved);
    try {
      const pictures = reopened.getPictures();
      expect(
        pictures.length,
        `${backend}: raw and typed APIC both readable`,
      ).toStrictEqual(2);
      expect(
        reopened.getId3v2Frames("APIC").length,
        `${backend}: both physical APIC frames survive`,
      ).toStrictEqual(2);
      const added = pictures.find(
        (p) => p.description === TEST_PICTURES.frontCover.description,
      );
      expect(
        added?.mimeType,
        `${backend}: the new APIC carries the added picture MIME`,
      ).toStrictEqual(TEST_PICTURES.frontCover.mimeType);
      expect(
        added?.data,
        `${backend}: the new APIC carries the added picture bytes`,
      ).toStrictEqual(TEST_PICTURES.frontCover.data);
    } finally {
      reopened.dispose();
    }
  });

  it(`[${backend}] addPicture on MPEG leaves existing APEv2 artwork untouched`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const base = await readFileData("tests/test-files/mp3/kiss-snippet.mp3");
    const file = await taglib.open(base);
    let withId3: Uint8Array;
    try {
      file.setPictures([TEST_PICTURES.frontCover]);
      expect(file.save()).toStrictEqual(true);
      withId3 = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const apeArt = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);
    const seed = withApeFrontCover(withId3, apeArt);
    const apeBefore = apeFrontCoverBinary(seed);
    expect(apeBefore !== undefined, `${backend}: seed APE item`).toBe(true);

    const added = await addAndSave(taglib, seed, TEST_PICTURES.backCover);
    const apeAfter = apeFrontCoverBinary(added);
    expect(apeAfter, `${backend}: APE item still present`).toBeDefined();
    expect(
      containsBytes(apeAfter ?? new Uint8Array(), apeArt),
      `${backend}: APE artwork still present`,
    ).toBe(true);
    expect(
      sameBytes(apeAfter ?? new Uint8Array(), apeBefore ?? new Uint8Array()),
      `${backend}: APE front-cover item unchanged`,
    ).toBe(true);
    const reopened = await taglib.open(added.slice());
    try {
      expect(
        reopened.getId3v2Frames("APIC").length,
        `${backend}: existing and newly added APIC frames`,
      ).toStrictEqual(2);
      const compare = (a: string | undefined, b: string | undefined) =>
        (a ?? "").localeCompare(b ?? "");
      const pictures = reopened.getPictures();
      expect(
        pictures.map((picture) => picture.description).sort(compare),
        `${backend}: both ID3v2 pictures readable`,
      ).toStrictEqual(
        [
          TEST_PICTURES.frontCover.description,
          TEST_PICTURES.backCover.description,
        ].sort(compare),
      );
      expect(
        pictures.find(
          (pic) => pic.description === TEST_PICTURES.frontCover.description,
        )?.data,
        `${backend}: existing ID3v2 picture payload kept`,
      ).toStrictEqual(TEST_PICTURES.frontCover.data);
      expect(
        pictures.find(
          (pic) => pic.description === TEST_PICTURES.backCover.description,
        )?.data,
        `${backend}: added ID3v2 picture payload`,
      ).toStrictEqual(TEST_PICTURES.backCover.data);
    } finally {
      reopened.dispose();
    }
  });

  // taglib-mfmy.49.1: a picture type is one field across tags, as text is. The
  // APEv2 front cover stays shown beside the new ID3v2 back cover.
  it(`[${backend}] addPicture on MPEG with APE-only artwork writes ID3v2 for keep and remove`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const base = await readFileData("tests/test-files/mp3/kiss-snippet.mp3");
    const apeArt = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6, 5]);
    const seed = withApeFrontCover(base, apeArt);
    const apeBefore = apeFrontCoverBinary(seed);
    expect(apeBefore, `${backend}: seed APE item`).toBeDefined();

    for (const id3v1 of ["keep", "remove"] as const) {
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.addPicture(TEST_PICTURES.backCover);
        expect(file.save({ id3v1 }), `${backend} ${id3v1}: save`).toStrictEqual(
          true,
        );
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        sameBytes(
          apeFrontCoverBinary(saved) ?? new Uint8Array(),
          apeBefore ?? new Uint8Array(),
        ),
        `${backend} ${id3v1}: APE front-cover item untouched`,
      ).toBe(true);
      const reopened = await taglib.open(saved.slice());
      try {
        expect(
          reopened.getId3v2Frames("APIC").length,
          `${backend} ${id3v1}: ID3v2 APIC written`,
        ).toStrictEqual(1);
        const pictures = reopened.getPictures();
        expect(
          pictures.map((picture) => picture.description),
          `${backend} ${id3v1}: saved picture, then the APEv2 one`,
        ).toStrictEqual([TEST_PICTURES.backCover.description, "Ape Front"]);
        expect(
          pictures[0]?.data,
          `${backend} ${id3v1}: picture bytes`,
        ).toStrictEqual(BLUE_JPEG);
      } finally {
        reopened.dispose();
      }
    }
  });

  // taglib-mfmy.49.1: the front cover is one field across ID3v2 and APEv2. The
  // ID3v2 tag takes the shown APEv2 cover and the new one; APEv2, which has one
  // front slot, keeps the first of them, its own.
  it(`[${backend}] addPicture(FrontCover) on MPEG writes ID3v2 and keeps the APE slot`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const base = await readFileData("tests/test-files/mp3/kiss-snippet.mp3");
    const apeArt = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 3, 2, 1, 0]);
    const seed = withApeFrontCover(base, apeArt);
    expect(
      apeFrontCoverBinary(seed),
      `${backend}: seed APE item`,
    ).toBeDefined();

    const file = await taglib.open(seed.slice());
    let saved: Uint8Array;
    try {
      file.addPicture(TEST_PICTURES.frontCover);
      expect(file.save(), `${backend}: save`).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      sameBytes(
        apeFrontCoverBinary(saved) ?? new Uint8Array(),
        apeFrontCoverBinary(seed) ?? new Uint8Array(),
      ),
      `${backend}: APE front-cover slot untouched`,
    ).toBe(true);
    const reopened = await taglib.open(saved.slice());
    try {
      expect(
        reopened
          .getPictures()
          .map((picture) => [picture.type, picture.description, picture.data]),
        `${backend}: the APEv2 cover, then the new one, from ID3v2`,
      ).toStrictEqual([
        ["FrontCover", "Ape Front", apeArt],
        ["FrontCover", TEST_PICTURES.frontCover.description, RED_PNG],
      ]);
      expect(
        reopened.getId3v2Frames("APIC").length,
        `${backend}: both in ID3v2`,
      ).toStrictEqual(2);
    } finally {
      reopened.dispose();
    }
  });

  // taglib-mfmy.49.1 review: an APEv2 slot that holds the image shown already
  // keeps its bytes, the file name some taggers put before it included.
  it(`[${backend}] an APEv2 copy of the shown cover keeps its file name`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const base = await readFileData("tests/test-files/mp3/kiss-snippet.mp3");
    const file = await taglib.open(base);
    let withId3: Uint8Array;
    try {
      file.setPictures([{ ...TEST_PICTURES.frontCover, description: "" }]);
      expect(file.save()).toStrictEqual(true);
      withId3 = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const named = cat(enc.encode("cover.png\0"), TEST_PICTURES.frontCover.data);
    const seed = withApeItems(withId3, [["Cover Art (Front)", named]]);
    const edited = await taglib.open(seed.slice());
    let saved: Uint8Array;
    try {
      edited.addPicture({ ...TEST_PICTURES.backCover, type: "FrontCover" });
      expect(edited.save(), `${backend}: save`).toStrictEqual(true);
      saved = edited.getFileBuffer();
    } finally {
      edited.dispose();
    }
    expect(
      apeFrontCoverBinary(saved),
      `${backend}: APEv2 front item`,
    ).toStrictEqual(named);
  });

  // taglib-mfmy.49.1 review: an edit of one APEv2 slot rewrote the other through
  // TagLib's reader, which takes the bytes up to a NUL for a description unless
  // they start like a JPEG or PNG, so a GIF lost its header.
  it(`[${backend}] an edit of one APEv2 slot keeps the other's bytes`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const base = await readFileData("tests/test-files/mp3/kiss-snippet.mp3");
    // Before its first NUL, bytes that are no UTF-8 text.
    const gif = cat(
      enc.encode("GIF89a"),
      Uint8Array.of(0x90, 0x01, 0x2c, 0x01, 0xf7, 0x00, 0x00),
      enc.encode("GIFBODY"),
    );
    const seed = withApeItems(base, [
      ["Cover Art (Front)", gif],
      ["Cover Art (Back)", cat(enc.encode("b\0"), BLUE_JPEG)],
    ]);
    const before = apeFrontCoverBinary(seed);
    expect(before, `${backend}: seed front item`).toStrictEqual(gif);
    const file = await taglib.open(seed.slice());
    let saved: Uint8Array;
    try {
      replaceAudioFilePictureByType(file, TEST_PICTURES.backCover);
      expect(file.save(), `${backend}: save`).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(apeFrontCoverBinary(saved), `${backend}: front item`).toStrictEqual(
      gif,
    );
  });

  // taglib-mfmy.79: TagLib reads a legacy COVERART picture as "image/" and keeps
  // COVERARTMIME as text. Its type moves into the picture.
  it(`[${backend}] a legacy COVERART picture keeps its MIME type`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const legacy = async (
      path: string,
      mime?: string,
      data: Uint8Array = RED_PNG,
    ) => {
      const file = await taglib.open(await readFileData(path));
      try {
        file.removePictures();
        file.setProperty("COVERART", Buffer.from(data).toString("base64"));
        if (mime !== undefined) file.setProperty("COVERARTMIME", mime);
        expect(file.save()).toStrictEqual(true);
        return file.getFileBuffer();
      } finally {
        file.dispose();
      }
    };
    const FLAC = "tests/test-files/flac/kiss-snippet.flac";
    const OGG = "tests/test-files/ogg/kiss-snippet.ogg";
    const cases: [string, string | undefined, Uint8Array][] = [
      [FLAC, "image/x-test", RED_PNG],
      [FLAC, undefined, RED_PNG],
      [OGG, "image/x-test", RED_PNG],
      [OGG, undefined, RED_PNG],
      [FLAC, undefined, enc.encode("GIF89a-body")],
      [FLAC, undefined, enc.encode("no known signature")],
    ];
    const results: unknown[] = [];
    for (const [path, mime, data] of cases) {
      const file = await taglib.open(await legacy(path, mime, data));
      try {
        const read = file.getPictures().map((p) => p.mimeType);
        file.removePictures();
        expect(file.save()).toStrictEqual(true);
        const left = Buffer.from(file.getFileBuffer()).includes("COVERART");
        results.push([read, left]);
      } finally {
        file.dispose();
      }
    }
    // With COVERARTMIME its type; without, the one its bytes show, if any.
    expect(results).toStrictEqual([
      [["image/x-test"], false],
      [["image/png"], false],
      [["image/x-test"], false],
      [["image/png"], false],
      [["image/gif"], false],
      [["image/"], false],
    ]);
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
