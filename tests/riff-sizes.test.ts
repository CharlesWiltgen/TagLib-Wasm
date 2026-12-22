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
    // As ffmpeg reads it, whatever the chunk itself states.
    if (long && name === "data") size = audioSize;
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

/** `file` with the marker of a WAV that has 32 bits for its sizes. */
const asPlain = (file: Buffer) =>
  Buffer.concat([text("RIFF"), file.subarray(4)]);
const startingLikeChunk = Buffer.from(wav(0));
startingLikeChunk.write("LIST\x7f\x7f\x7f\x7f", 44, "latin1");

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
  ["a WAV with the chunk ds64", asPlain(rf64(0xffffffff, 0))],
  ["a WAV whose audio begins like a chunk", startingLikeChunk],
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
        const start = file.length - AUDIO.length;
        expect(audio.map(({ body }) => body)).toStrictEqual([
          file.subarray(start),
        ]);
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

    it("goes by the size in ds64 where only the audio of an RF64 states none", async () => {
      await useSimpleBackend(backend === "emscripten");
      const old = Buffer.concat([
        text("LIST"),
        u32(16),
        text("INFOINAM"),
        u32(4),
        text("Old\0"),
      ]);
      // An odd chunk has a byte of padding behind it.
      const file = Buffer.concat([rf64(0, AUDIO.length), Buffer.alloc(1), old]);
      expect((await readTags(file)).title).toStrictEqual(["Old"]);
      const { bytes } = await applyTags(file, { title: "New" });
      expect((await readTags(bytes)).title).toStrictEqual(["New"]);
      const audio = chunksOf(bytes, false).filter(
        ({ name }) => name === "data",
      );
      expect(audio.map(({ body }) => body)).toStrictEqual([AUDIO]);
    });

    it("saves a WAV that has neither audio nor anything behind it", async () => {
      await useSimpleBackend(backend === "emscripten");
      const { bytes } = await applyTags(wav(0).subarray(0, -AUDIO.length), {
        title: "T",
      });
      expect((await readTags(bytes)).title).toStrictEqual(["T"]);
    });

    it("keeps each of several data chunks", async () => {
      await useSimpleBackend(backend === "emscripten");
      const data = (body: string) =>
        Buffer.concat([text("data"), u32(body.length), text(body)]);
      const file = Buffer.concat([
        wav(0).subarray(0, 36),
        data("first one!"),
        data("second"),
      ]);
      const { bytes } = await applyTags(file, { title: "T" });
      const audio = chunksOf(bytes, false).filter(
        ({ name }) => name === "data",
      );
      expect(audio.map(({ body }) => body.toString())).toStrictEqual([
        "first one!",
        "second",
      ]);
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
  "[wasi] audio of several GB",
  () => {
    const FULL = 0xffffffff;
    const AUDIO_SIZE = 2 ** 32 + 300_000;

    async function inLargeFile(
      start: Buffer,
      run: (path: string, size: number) => Promise<void>,
      audioSize = AUDIO_SIZE,
    ): Promise<void> {
      await useSimpleBackend(false);
      const dir = await mkdtemp(join(tmpdir(), "taglib-riff-"));
      try {
        const path = join(dir, "large.wav");
        const head = start.subarray(0, -AUDIO.length);
        const file = await open(path, "w");
        await file.write(head, 0, head.length, 0);
        await file.truncate(head.length + audioSize);
        await file.close();
        await run(path, head.length + audioSize);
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
        const head = await partOf(path, 0, 80);
        const next = await partOf(path, size, 4);
        expect([
          head.readBigUInt64LE(28),
          head.readUInt32LE(76),
          next.toString("latin1").toLowerCase(),
        ]).toStrictEqual([BigInt(AUDIO_SIZE), FULL, "id3 "]);
      }),
    );

    const partOf = async (path: string, at: number, length: number) => {
      const file = await open(path);
      const { buffer } = await file.read(Buffer.alloc(length), 0, length, at);
      await file.close();
      return buffer;
    };

    // SoX cuts the size to whole samples: 24-bit stereo gives the second one.
    it.each([
      ["a WAV", wav(0x7ffff000), 40],
      ["a WAV of 24 bits", wav(0x7fffeffc), 40],
      ["an AIFF", aiff(0x7f000008), 42],
      ["an AIFF of 24 bits", aiff(0x7f000004), 42],
    ])("of %s that SoX wrote to a pipe stays whole", (_, start, sizeAt) => {
      const audioSize = 2 ** 31 + 300_000;
      return inLargeFile(
        start,
        async (path, size) => {
          await applyTagsToFile(path, { title: "T" });
          expect((await readTags(path)).title).toStrictEqual(["T"]);
          const stated = await partOf(path, sizeAt, 4);
          const isBig = sizeAt === 42;
          expect([
            isBig ? stated.readUInt32BE() : stated.readUInt32LE(),
            (await partOf(path, size, 4)).toString("latin1").toLowerCase(),
          ]).toStrictEqual([audioSize, "id3 "]);
        },
        audioSize,
      );
    });

    // Apple's software goes by it, and plays only the start where it has wrapped.
    it("of a WAV that a tag takes past 4 GB: the file states the largest size", () =>
      inLargeFile(
        wav(FULL - 299),
        async (path) => {
          for (const title of ["T".repeat(1000), "Second"]) {
            await applyTagsToFile(path, { title });
            expect((await readTags(path)).title).toStrictEqual([title]);
            expect((await partOf(path, 4, 4)).readUInt32LE()).toBe(FULL);
          }
        },
        FULL - 299,
      ));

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
