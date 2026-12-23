/**
 * Thin-11: targeted picture replacement must run as one native operation that
 * retains untouched native picture entries (FLAC geometry/palette included)
 * and each helper must acquire the audio recording once.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  _resetPlatformIO,
  _setPlatformIOForTesting,
  getPlatformIO,
} from "../src/runtime/platform-io.ts";
import { replacePictureByType, setBufferMode } from "../src/simple/index.ts";
import { importPictureWithType } from "../src/file-utils/index.ts";
import type { Picture } from "../src/types.ts";
import { BLUE_JPEG, RED_PNG } from "./test-utils.ts";
import { useSimpleBackend } from "./simple-backend.ts";

const FLAC = "tests/test-files/flac/kiss-snippet.flac";
afterEach(() => {
  _resetPlatformIO();
});

function u32be(value: number): Uint8Array {
  return Uint8Array.from([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

interface PictureBlock {
  readonly type: number;
  readonly mimeType: string;
  readonly description: string;
  readonly width: number;
  readonly height: number;
  readonly colorDepth: number;
  readonly numColors: number;
  readonly data: Uint8Array;
}

function flacPictureBlock(
  type: number,
  mimeType: string,
  description: string,
  width: number,
  height: number,
  colorDepth: number,
  numColors: number,
  data: Uint8Array,
): Uint8Array {
  const enc = new TextEncoder();
  const mime = enc.encode(mimeType);
  const desc = enc.encode(description);
  const body = cat(
    u32be(type),
    u32be(mime.length),
    mime,
    u32be(desc.length),
    desc,
    u32be(width),
    u32be(height),
    u32be(colorDepth),
    u32be(numColors),
    u32be(data.length),
    data,
  );
  const header = Uint8Array.from([
    0x06, // PICTURE, not last
    (body.length >>> 16) & 0xff,
    (body.length >>> 8) & 0xff,
    body.length & 0xff,
  ]);
  return cat(header, body);
}

function flacPictureBlocks(bytes: Uint8Array): PictureBlock[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const blocks: PictureBlock[] = [];
  let pos = 4;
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

async function flacWithGeometryPictures(): Promise<{
  bytes: Uint8Array;
  front: PictureBlock;
  back: PictureBlock;
}> {
  const base = new Uint8Array(await readFile(FLAC));
  const front = {
    type: 3,
    mimeType: "image/png",
    description: "Old front",
    width: 600,
    height: 400,
    colorDepth: 24,
    numColors: 256,
    data: RED_PNG,
  };
  const back = {
    type: 4,
    mimeType: "image/jpeg",
    description: "Kept back",
    width: 321,
    height: 123,
    colorDepth: 8,
    numColors: 7,
    data: BLUE_JPEG,
  };
  const streamInfoEnd = 42;
  const bytes = cat(
    base.subarray(0, streamInfoEnd),
    flacPictureBlock(
      front.type,
      front.mimeType,
      front.description,
      front.width,
      front.height,
      front.colorDepth,
      front.numColors,
      front.data,
    ),
    flacPictureBlock(
      back.type,
      back.mimeType,
      back.description,
      back.width,
      back.height,
      back.colorDepth,
      back.numColors,
      back.data,
    ),
    base.subarray(streamInfoEnd),
  );
  return { bytes, front, back };
}

function expectReplacement(
  blocks: PictureBlock[],
  back: PictureBlock,
): PictureBlock {
  expect(blocks.length, "both pictures present").toStrictEqual(2);
  const kept = blocks.find((block) => block.description === back.description);
  expect(kept, "untouched back cover block preserved verbatim").toStrictEqual(
    back,
  );
  const replaced = blocks.find((block) => block.type === 3);
  expect(replaced, "replacement front cover present").toBeDefined();
  return replaced!;
}

for (const backend of [
  { id: "wasi", bufferMode: false },
  { id: "emscripten", bufferMode: true },
] as const) {
  describe(`[${backend.id}] thin11 targeted picture replacement`, () => {
    beforeAll(async () => {
      await useSimpleBackend(backend.bufferMode);
    });

    it("replacePictureByType preserves untouched FLAC picture geometry", async () => {
      const { bytes, back } = await flacWithGeometryPictures();
      const replacement: Picture = {
        mimeType: "image/jpeg",
        data: BLUE_JPEG,
        type: "FrontCover",
        description: "New front",
      };
      const result = await replacePictureByType(bytes, replacement);
      const blocks = flacPictureBlocks(result);
      const replaced = expectReplacement(blocks, back);
      expect(replaced.mimeType).toStrictEqual("image/jpeg");
      expect(replaced.description).toStrictEqual("New front");
      expect(replaced.data).toStrictEqual(BLUE_JPEG);
    });

    it("importPictureWithType preserves untouched FLAC picture geometry", async () => {
      const { bytes, back } = await flacWithGeometryPictures();
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-import-"));
      try {
        const audioPath = join(dir, "audio.flac");
        const imagePath = join(dir, "cover.jpg");
        await writeFile(audioPath, bytes);
        await writeFile(imagePath, BLUE_JPEG);
        await importPictureWithType(audioPath, imagePath, "FrontCover", {
          description: "Imported front",
        });
        const blocks = flacPictureBlocks(
          new Uint8Array(await readFile(audioPath)),
        );
        const replaced = expectReplacement(blocks, back);
        expect(replaced.mimeType).toStrictEqual("image/jpeg");
        expect(replaced.description).toStrictEqual("Imported front");
        expect(replaced.data).toStrictEqual(BLUE_JPEG);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("replacePictureByType and importPictureWithType each acquire the audio source once", async () => {
      const { bytes } = await flacWithGeometryPictures();
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-once-"));
      try {
        const target = join(dir, "audio.flac");
        await writeFile(target, bytes);
        const sub = join(dir, "sub");
        await mkdir(sub, { recursive: true });
        const forcedInput = `${sub}${sep}..${sep}audio.flac`;
        const imagePath = join(dir, "cover.jpg");
        await writeFile(imagePath, BLUE_JPEG);
        const readPaths: string[] = [];
        const real = getPlatformIO();
        const record = (path: string) => {
          if (path.endsWith("audio.flac")) readPaths.push(path);
        };
        const originalPartial = real.readPartial?.bind(real);
        _setPlatformIOForTesting({
          ...real,
          async readFile(path, expected) {
            record(path);
            return real.readFile(path, expected);
          },
          ...(originalPartial
            ? {
                async readPartial(
                  path: string,
                  headerSize: number,
                  footerSize: number,
                  expected: Parameters<NonNullable<typeof originalPartial>>[3],
                ) {
                  record(path);
                  return originalPartial(
                    path,
                    headerSize,
                    footerSize,
                    expected,
                  );
                },
              }
            : {}),
        });
        try {
          await replacePictureByType(forcedInput, {
            mimeType: "image/jpeg",
            data: BLUE_JPEG,
            type: "FrontCover",
            description: "New front",
          });
          expect(
            readPaths.length,
            "replacePictureByType acquires the recording once",
          ).toStrictEqual(1);
          readPaths.length = 0;
          await importPictureWithType(forcedInput, imagePath, "FrontCover", {
            description: "Imported front",
          });
          expect(
            readPaths.length,
            "importPictureWithType acquires the recording once",
          ).toStrictEqual(1);
        } finally {
          _resetPlatformIO();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
}
