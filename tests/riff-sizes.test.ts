/**
 * @fileoverview A WAV or AIFF file whose audio states more bytes than the file has, as
 * ffmpeg writes to a pipe and as a recording leaves that broke off. TagLib reads it by
 * the length of the file, but adds the tag behind the audio without correcting that size.
 * The tag was then part of the audio: no reader found it, and players played it as noise.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { applyTags, readTags } from "../src/simple.ts";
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
const aiff = Buffer.concat([
  text("FORM"),
  u32(90_000, true),
  text("AIFF"),
  COMM,
  text("SSND"),
  u32(80_000, true),
  AUDIO,
]);

const FILES: [string, Buffer][] = [
  ["a WAV from a pipe", wav(0xffffffff)],
  ["a WAV that broke off", wav(9000)],
  ["an AIFF that broke off", aiff],
  ["an RF64 from a pipe", rf64(0xffffffff, 0)],
  ["an RF64 that broke off", rf64(0xffffffff, 90_000)],
  ["an RF64 with a small size of its own", rf64(9000, 0)],
];

for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] audio that states more bytes than the file has`, () => {
    it.each(FILES)("%s keeps its audio and shows the tag", async (_, file) => {
      await useSimpleBackend(backend === "emscripten");
      const isBig = file === aiff;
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
