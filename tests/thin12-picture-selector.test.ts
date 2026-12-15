/**
 * Thin-12: Xiph targeted picture replacement uses an independent pointer
 * snapshot and destroys the shared Xiph list before mutating, so existing
 * front/back pictures keep their payloads and geometry (Vorbis + Opus, both
 * backends).
 */
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { replaceAudioFilePictureByType } from "../src/taglib/audio-file-surface.ts";
import type { Picture } from "../src/types.ts";
import { BLUE_JPEG, RED_PNG } from "./test-utils.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
const encoder = new TextEncoder();

function bytesAt(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function u32le(value: number): Uint8Array {
  return Uint8Array.from([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);
}

function u32be(value: number): Uint8Array {
  return Uint8Array.from([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function readU32le(bytes: Uint8Array, at: number): number {
  return (
    (bytes[at] ?? 0) |
    ((bytes[at + 1] ?? 0) << 8) |
    ((bytes[at + 2] ?? 0) << 16) |
    ((bytes[at + 3] ?? 0) << 24)
  );
}

function readU32be(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at] ?? 0) << 24) |
    ((bytes[at + 1] ?? 0) << 16) |
    ((bytes[at + 2] ?? 0) << 8) |
    (bytes[at + 3] ?? 0)
  );
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function oggCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1) >>> 0;
    }
  }
  return crc >>> 0;
}

type SeedPicture = {
  readonly type: number;
  readonly mimeType: string;
  readonly description: string;
  readonly width: number;
  readonly height: number;
  readonly colorDepth: number;
  readonly numColors: number;
  readonly data: Uint8Array;
};

function flacPictureBlock(picture: SeedPicture): Uint8Array {
  const mime = encoder.encode(picture.mimeType);
  const description = encoder.encode(picture.description);
  return concat(
    u32be(picture.type),
    u32be(mime.length),
    mime,
    u32be(description.length),
    description,
    u32be(picture.width),
    u32be(picture.height),
    u32be(picture.colorDepth),
    u32be(picture.numColors),
    u32be(picture.data.length),
    picture.data,
  );
}

function parseFlacPicture(block: Uint8Array): SeedPicture {
  const decoder = new TextDecoder();
  let at = 0;
  const next = () => {
    const value = readU32be(block, at);
    at += 4;
    return value;
  };
  const type = next();
  const mimeLength = next();
  const mimeType = decoder.decode(block.subarray(at, at + mimeLength));
  at += mimeLength;
  const descriptionLength = next();
  const description = decoder.decode(
    block.subarray(at, at + descriptionLength),
  );
  at += descriptionLength;
  const width = next();
  const height = next();
  const colorDepth = next();
  const numColors = next();
  const dataLength = next();
  const data = block.slice(at, at + dataLength);
  return {
    type,
    mimeType,
    description,
    width,
    height,
    colorDepth,
    numColors,
    data,
  };
}

interface OggPage {
  readonly start: number;
  readonly payloadStart: number;
  readonly payloadEnd: number;
  readonly payload: Uint8Array;
}

function parseOggPage(bytes: Uint8Array, start: number): OggPage {
  if (bytesAt(bytes, start, 4) !== "OggS") {
    throw new Error(`expected OggS page at ${start}`);
  }
  const segmentCount = bytes[start + 26] ?? 0;
  let payloadLength = 0;
  for (let i = 0; i < segmentCount; i++) {
    payloadLength += bytes[start + 27 + i] ?? 0;
  }
  const payloadStart = start + 27 + segmentCount;
  const payloadEnd = payloadStart + payloadLength;
  // account for continuation segments explicitly
  let remaining = payloadLength;
  let cursor = payloadStart;
  const segments = bytes.subarray(start + 27, start + 27 + segmentCount);
  for (const length of segments) {
    cursor += length;
    remaining -= length;
  }
  if (remaining !== 0 || cursor !== payloadEnd) {
    throw new Error("malformed Ogg page");
  }
  return {
    start,
    payloadStart,
    payloadEnd,
    payload: bytes.subarray(payloadStart, payloadEnd),
  };
}

function buildOggPage(
  templateHeader: Uint8Array,
  payload: Uint8Array,
): Uint8Array {
  const lacing: number[] = [];
  let remaining = payload.length;
  while (remaining >= 255) {
    lacing.push(255);
    remaining -= 255;
  }
  lacing.push(remaining);
  if (lacing.length > 255) throw new Error("payload needs multiple pages");
  const page = new Uint8Array(27 + lacing.length + payload.length);
  page.set(templateHeader.subarray(0, 27), 0);
  page[26] = lacing.length;
  page.set(Uint8Array.from(lacing), 27);
  page.set(payload, 27 + lacing.length);
  page.fill(0, 22, 26);
  const crc = oggCrc(page);
  page[22] = crc & 0xff;
  page[23] = (crc >>> 8) & 0xff;
  page[24] = (crc >>> 16) & 0xff;
  page[25] = (crc >>> 24) & 0xff;
  return page;
}

/** Insert METADATA_BLOCK_PICTURE fields into the existing comment page. */
function injectXiphPictures(
  original: Uint8Array,
  pictures: readonly SeedPicture[],
): Uint8Array {
  const first = parseOggPage(original, 0);
  const second = parseOggPage(original, first.payloadEnd);
  const payload = second.payload;
  const vorbis = bytesAt(payload, 0, 7) === "\x03vorbis";
  const opus = bytesAt(payload, 0, 8) === "OpusTags";
  if (!vorbis && !opus) throw new Error("unexpected Ogg comment packet");
  const prefixLength = vorbis ? 7 : 8;
  let at = prefixLength;
  const vendorLength = readU32le(payload, at);
  at += 4;
  const vendor = payload.subarray(at, at + vendorLength);
  at += vendorLength;
  const fieldCount = readU32le(payload, at);
  at += 4;
  const fields: Uint8Array[] = [];
  for (let i = 0; i < fieldCount; i++) {
    const length = readU32le(payload, at);
    at += 4;
    fields.push(payload.subarray(at, at + length));
    at += length;
  }
  if (vorbis) {
    if (payload[at] !== 1) throw new Error("missing Vorbis framing bit");
    at += 1;
  }
  for (const picture of pictures) {
    const encoded = Buffer.from(flacPictureBlock(picture)).toString("base64");
    fields.push(encoder.encode(`METADATA_BLOCK_PICTURE=${encoded}`));
  }
  const parts: Uint8Array[] = [
    payload.subarray(0, prefixLength),
    u32le(vendor.length),
    vendor,
    u32le(fields.length),
  ];
  for (const field of fields) {
    parts.push(u32le(field.length), field);
  }
  if (vorbis) parts.push(Uint8Array.of(1));
  const newPayload = concat(...parts);
  const header = original.subarray(second.start, second.start + 27);
  const newPage = buildOggPage(header, newPayload);
  return concat(
    original.subarray(0, second.start),
    newPage,
    original.subarray(second.payloadEnd),
  );
}

function oggPackets(bytes: Uint8Array): Uint8Array[] {
  const packets: Uint8Array[] = [];
  let chunks: Uint8Array[] = [];
  let position = 0;
  while (
    position + 27 <= bytes.length &&
    bytesAt(bytes, position, 4) === "OggS"
  ) {
    const page = parseOggPage(bytes, position);
    let cursor = page.payloadStart;
    const segmentCount = bytes[position + 26] ?? 0;
    for (let i = 0; i < segmentCount; i++) {
      const length = bytes[position + 27 + i] ?? 0;
      chunks.push(bytes.subarray(cursor, cursor + length));
      cursor += length;
      if (length < 255) {
        packets.push(concat(...chunks));
        chunks = [];
      }
    }
    position = page.payloadEnd;
  }
  return packets;
}

function savedXiphPictures(bytes: Uint8Array): SeedPicture[] {
  const comment = oggPackets(bytes)[1];
  if (comment === undefined) throw new Error("missing comment packet");
  const vorbis = bytesAt(comment, 0, 7) === "\x03vorbis";
  const opus = bytesAt(comment, 0, 8) === "OpusTags";
  if (!vorbis && !opus) throw new Error("unexpected comment packet");
  let at = vorbis ? 7 : 8;
  const vendorLength = readU32le(comment, at);
  at += 4 + vendorLength;
  const fieldCount = readU32le(comment, at);
  at += 4;
  const pictures: SeedPicture[] = [];
  for (let i = 0; i < fieldCount; i++) {
    const length = readU32le(comment, at);
    at += 4;
    const field = new TextDecoder().decode(comment.subarray(at, at + length));
    at += length;
    const prefix = "METADATA_BLOCK_PICTURE=";
    if (!field.startsWith(prefix)) continue;
    const encoded = field.slice(prefix.length);
    const decoded = new Uint8Array(Buffer.from(encoded, "base64"));
    pictures.push(parseFlacPicture(decoded));
  }
  return pictures;
}

const SEED_FRONT: SeedPicture = {
  type: 3,
  mimeType: "image/png",
  description: "Seed front",
  width: 601,
  height: 401,
  colorDepth: 24,
  numColors: 255,
  data: RED_PNG,
};

const SEED_BACK: SeedPicture = {
  type: 4,
  mimeType: "image/jpeg",
  description: "Seed back",
  width: 321,
  height: 123,
  colorDepth: 8,
  numColors: 7,
  data: BLUE_JPEG,
};

const XIPH_FIXTURES = [
  { label: "Vorbis", path: "tests/test-files/ogg/kiss-snippet.ogg" },
  { label: "Opus", path: "tests/test-files/opus/kiss-snippet.opus" },
] as const;

async function seededXiph(fixturePath: string): Promise<Uint8Array> {
  const original = new Uint8Array(await readFile(fixturePath));
  return injectXiphPictures(original, [SEED_FRONT, SEED_BACK]);
}

function publicPicture(
  type: Picture["type"],
  data: Uint8Array,
  mimeType: string,
  description: string,
): Picture {
  return { mimeType, data, type, description };
}

for (const backend of BACKENDS) {
  for (const fixture of XIPH_FIXTURES) {
    describe(`[${backend}] thin12 Xiph picture replacement (${fixture.label})`, () => {
      it("replacing an existing type keeps untouched payload and geometry", async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const seeded = await seededXiph(fixture.path);
        const replacementData = Uint8Array.from([...BLUE_JPEG, 0x12]);
        const file = await tl.open(seeded);
        try {
          expect(file.getPictures().length).toStrictEqual(2);
          replaceAudioFilePictureByType(
            file,
            publicPicture(
              "FrontCover",
              replacementData,
              "image/jpeg",
              "New front",
            ),
          );
          expect(file.save()).toStrictEqual(true);
          const saved = file.getFileBuffer();
          const blocks = savedXiphPictures(saved);
          expect(
            blocks.length,
            "old front removed, new front appended",
          ).toStrictEqual(2);
          const kept = blocks.find((block) => block.type === 4);
          expect(kept, "untouched back picture preserved").toStrictEqual(
            SEED_BACK,
          );
          const replaced = blocks.find((block) => block.type === 3);
          expect(replaced).toBeDefined();
          expect(replaced?.description).toStrictEqual("New front");
          expect(replaced?.mimeType).toStrictEqual("image/jpeg");
          expect(replaced?.data).toStrictEqual(replacementData);

          const reopened = await tl.open(saved);
          try {
            const pictures = reopened.getPictures();
            expect(pictures.length).toStrictEqual(2);
            expect(
              pictures.find((picture) => picture.type === "BackCover")?.data,
            ).toStrictEqual(BLUE_JPEG);
            expect(
              pictures.find((picture) => picture.type === "FrontCover")?.data,
            ).toStrictEqual(replacementData);
          } finally {
            reopened.dispose();
          }
        } finally {
          file.dispose();
        }
      });

      it("replacing an absent type appends without clearing existing pictures", async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const seeded = await seededXiph(fixture.path);
        const addedData = Uint8Array.from([...RED_PNG, 0x34]);
        const file = await tl.open(seeded);
        try {
          replaceAudioFilePictureByType(
            file,
            publicPicture("Artist", addedData, "image/png", "New artist"),
          );
          expect(file.save()).toStrictEqual(true);
          const saved = file.getFileBuffer();
          const blocks = savedXiphPictures(saved);
          expect(
            blocks.length,
            "both existing pictures plus new artist",
          ).toStrictEqual(3);
          expect(blocks.find((block) => block.type === 3)).toStrictEqual(
            SEED_FRONT,
          );
          expect(blocks.find((block) => block.type === 4)).toStrictEqual(
            SEED_BACK,
          );
          const added = blocks.find((block) => block.type === 8);
          expect(added).toBeDefined();
          expect(added?.data).toStrictEqual(addedData);
          expect(added?.description).toStrictEqual("New artist");

          const reopened = await tl.open(saved);
          try {
            const pictures = reopened.getPictures();
            expect(pictures.length).toStrictEqual(3);
            expect(
              pictures.find((picture) => picture.type === "Artist")?.data,
            ).toStrictEqual(addedData);
            expect(
              pictures.find((picture) => picture.type === "FrontCover")?.data,
            ).toStrictEqual(RED_PNG);
          } finally {
            reopened.dispose();
          }
        } finally {
          file.dispose();
        }
      });
    });
  }
}

