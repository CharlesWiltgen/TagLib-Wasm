/**
 * @fileoverview A WAV or AIFF file whose audio states another size than it has, as
 * ffmpeg writes to a pipe and as a recording leaves that broke off. TagLib put the tag
 * inside the audio (a size of 0, or more than 4 GB of audio), or behind it without
 * correcting the size. No reader found the tag, and players played it as noise.
 */
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { applyTags, applyTagsToFile, readTags } from "../src/simple.ts";
import { expectRejects } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { useSimpleBackend } from "./simple-backend.ts";

type Chunk = { readonly name: string; readonly body: Buffer };

/** The chunks as every other program finds them: by the sizes that they state. */
function chunksOf(data: Uint8Array, isBig: boolean): Chunk[] {
  const bytes = Buffer.from(data);
  const long = bytes.toString("latin1", 0, 4) === "RF64";
  const chunks: Chunk[] = [];
  let audioSize = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const name = bytes.toString("latin1", at, at + 4);
    let size = isBig ? bytes.readUInt32BE(at + 4) : bytes.readUInt32LE(at + 4);
    if (name === "ds64") audioSize = Number(bytes.readBigUInt64LE(at + 16));
    if (long && name === "data" && size === 0xffffffff) size = audioSize;
    chunks.push({ name, body: bytes.subarray(at + 8, at + 8 + size) });
    at += 8 + size + (size % 2);
  }
  return chunks;
}

const u32 = (value: number, isBig = false) => {
  const bytes = Buffer.alloc(4);
  if (isBig) bytes.writeUInt32BE(value);
  else bytes.writeUInt32LE(value);
  return bytes;
};
const text = (value: string) => Buffer.from(value, "latin1");
const AUDIO = Buffer.from(Array.from({ length: 4001 }, (_, i) => i % 251));
const FORMAT = Buffer.concat([
  text("fmt "),
  u32(16),
  Buffer.from("0100020044ac000010b1020004001000", "hex"),
]);
const COMM = Buffer.concat([
  text("COMM"),
  u32(18, true),
  Buffer.from("0002000003e80010400eac44000000000000", "hex"),
]);
const ds64 = (audio: number) => {
  const body = Buffer.alloc(28);
  body.writeBigUInt64LE(BigInt(audio), 8);
  return Buffer.concat([text("ds64"), u32(28), body]);
};
const wav = (size: number) =>
  Buffer.concat([
    text("RIFF"),
    u32(0xffffffff),
    text("WAVE"),
    FORMAT,
    text("data"),
    u32(size),
    AUDIO,
  ]);
const rf64 = (size: number, audio: number) =>
  Buffer.concat([
    text("RF64"),
    u32(0xffffffff),
    text("WAVE"),
    ds64(audio),
    FORMAT,
    text("data"),
    u32(size),
    AUDIO,
  ]);
const aiff = (size: number) =>
  Buffer.concat([
    text("FORM"),
    u32(90_000, true),
    text("AIFF"),
    COMM,
    text("SSND"),
    u32(size, true),
    AUDIO,
  ]);

const FILES: [string, Buffer][] = [
  ["a WAV from a pipe", wav(0xffffffff)],
  ["a WAV that broke off", wav(9000)],
  ["a WAV that never got its size", wav(0)],
  ["an AIFF that broke off", aiff(80_000)],
  ["an AIFF from a pipe", aiff(0)],
  ["an RF64 from a pipe", rf64(0xffffffff, 0)],
  ["an RF64 that broke off", rf64(0xffffffff, 90_000)],
  ["an RF64 with a small size of its own", rf64(9000, 0)],
  ["an RF64 that never got its size", rf64(0, 0)],
];

for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] audio that states another size than it has`, () => {
    it.each(FILES)("%s keeps its audio and shows the tag", async (_, file) => {
      await useSimpleBackend(backend === "emscripten");
      const isBig = file.toString("latin1", 0, 4) === "FORM";
      let bytes: Uint8Array = new Uint8Array(file);
      for (const title of ["First", "A longer title ".repeat(100), "Last"]) {
        ({ bytes } = await applyTags(bytes, { title }));
        const audio = chunksOf(bytes, isBig).filter(({ name }) =>
          ["data", "SSND"].includes(name),
        );
        expect(audio.map(({ body }) => body)).toStrictEqual([AUDIO]);
        expect((await readTags(bytes)).title).toStrictEqual([title]);
      }
    });

    it("takes no tag for the audio of a WAV without any", async () => {
      await useSimpleBackend(backend === "emscripten");
      const list = Buffer.concat([
        text("LIST"),
        u32(16),
        text("INFOINAM"),
        u32(4),
        text("Old\0"),
      ]);
      const empty = Buffer.concat([wav(0).subarray(0, -AUDIO.length), list]);
      expect((await readTags(empty)).title).toStrictEqual(["Old"]);
      const { bytes } = await applyTags(empty, { title: "New" });
      expect((await readTags(bytes)).title).toStrictEqual(["New"]);
      const audio = chunksOf(bytes, false).filter(
        ({ name }) => name === "data",
      );
      expect(audio.map(({ body }) => body.length)).toStrictEqual([0]);
    });

    it("leaves the bytes of a whole file up to the tag as they are", async () => {
      await useSimpleBackend(backend === "emscripten");
      const before = await readFile(FIXTURE_PATH.wav);
      const { bytes } = await applyTags(FIXTURE_PATH.wav, { title: "T" });
      const audioOf = (data: Uint8Array) =>
        chunksOf(data, false).find(({ name }) => name === "data")?.body;
      expect(audioOf(bytes)).toStrictEqual(audioOf(before));
    });
  });
}

// A file system without sparse files would have to write all of it. Emscripten has the
// whole file in memory, which cannot hold this much.
describe.skipIf(process.platform === "win32")(
  "[wasi] more than 4 GB of audio",
  () => {
    const FULL = 0xffffffff;
    const AUDIO_SIZE = 2 ** 32 + 300_000;

    async function inLargeFile(
      start: Buffer,
      run: (path: string, size: number) => Promise<void>,
    ): Promise<void> {
      await useSimpleBackend(false);
      const dir = await mkdtemp(join(tmpdir(), "taglib-riff-"));
      try {
        const path = join(dir, "large.wav");
        const head = start.subarray(0, -AUDIO.length);
        const file = await open(path, "w");
        await file.write(head, 0, head.length, 0);
        await file.truncate(head.length + AUDIO_SIZE);
        await file.close();
        await run(path, head.length + AUDIO_SIZE);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    it.each([
      ["from a pipe", rf64(FULL, 0)],
      ["that never got its size", rf64(0, 0)],
    ])("of an RF64 %s stays whole, with the tag behind it", (_, start) =>
      inLargeFile(start, async (path, size) => {
        for (const title of ["First", "Second"]) {
          await applyTagsToFile(path, { title });
          expect((await readTags(path)).title).toStrictEqual([title]);
        }
        const file = await open(path);
        const { buffer: head } = await file.read(Buffer.alloc(80), 0, 80, 0);
        const { buffer: next } = await file.read(Buffer.alloc(4), 0, 4, size);
        await file.close();
        expect([
          head.readBigUInt64LE(28),
          head.readUInt32LE(76),
          next.toString("latin1").toLowerCase(),
        ]).toStrictEqual([BigInt(AUDIO_SIZE), FULL, "id3 "]);
      }),
    );

    it.each([
      ["from a pipe", wav(FULL)],
      ["that never got its size", wav(0)],
    ])(
      "of a WAV %s can be read, but not saved: it cannot state the size",
      (_, start) =>
        inLargeFile(start, async (path, size) => {
          expect((await readTags(path)).title).toBeUndefined();
          await expectRejects(
            () => applyTagsToFile(path, { title: "T" }),
            "SAVE_REFUSED",
            "4 GB",
          );
          expect((await stat(path)).size).toBe(size);
        }),
    );
  },
);
