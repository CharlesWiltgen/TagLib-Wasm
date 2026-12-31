/**
 * @fileoverview Which chunks a WAV or AIFF file has, and where its audio ends.
 *
 * Audio can state another size than it has, as ffmpeg writes to a pipe and as a recording
 * leaves that broke off. TagLib put the tag inside the audio (a size of 0, or more than 4 GB
 * of audio), or behind it without correcting the size. No reader found the tag, and players
 * played it as noise.
 *
 * TagLib took what stands behind the last chunk for another one, and wrote a size into it. It
 * stopped at a chunk with a NUL in its name, and saved nothing where that was the first.
 */
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  applyTags,
  applyTagsToFile,
  readProperties,
  readTags,
} from "../src/simple.ts";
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
/** `file` whose audio begins with `samples`, which can read as chunks. */
const startingWith = (file: Buffer, samples: Buffer) => {
  const bytes = Buffer.from(file);
  samples.copy(bytes, bytes.length - AUDIO.length);
  return bytes;
};
const EMPTY_CHUNK = text("0A/U\0\0\0\0");
/** What a tag's chunk begins with, and no tag in it. */
const NO_TAG = text("LIST\x04\0\0\0loud");
/** An RF64 with a ds64 that is too short for TagLib. */
const withShortDs64 = (size: number, audio: number) => {
  const file = rf64(size, audio);
  return Buffer.concat([
    file.subarray(0, 16),
    u32(24),
    file.subarray(20, 44),
    file.subarray(48),
  ]);
};
/** A tag with the title "Old". */
const LIST = Buffer.concat([
  text("LIST"),
  u32(16),
  text("INFOINAM"),
  u32(4),
  text("Old\0"),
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
  ["a WAV with the chunk ds64", asPlain(rf64(0xffffffff, 0))],
  [
    "a WAV whose audio begins like a chunk",
    startingWith(wav(0), text("LIST\x7f\x7f\x7f\x7f")),
  ],
  [
    "a WAV whose audio begins as a whole chunk would",
    startingWith(wav(0), EMPTY_CHUNK),
  ],
  [
    "an AIFF whose audio begins as a whole chunk would",
    startingWith(aiff(0), EMPTY_CHUNK),
  ],
  [
    "a WAV whose audio begins as the chunk of a tag would",
    startingWith(wav(0), NO_TAG),
  ],
  ["an RF64 whose own size is right, but not in ds64", rf64(AUDIO.length, 0)],
  ["an RF64 whose size is right only in ds64", rf64(9, AUDIO.length)],
  ["an RF64 with a ds64 that is too short", withShortDs64(0xffffffff, 0)],
];

/** Each order of \a items. */
const ordersOf = <T>(items: readonly T[]): T[][] =>
  items.length < 2
    ? [[...items]]
    : items.flatMap((item, i) =>
        ordersOf(items.filter((_, other) => other !== i)).map((rest) => [
          item,
          ...rest,
        ]),
      );
/** A chunk of odd size, with the byte of padding that it needs or without it. */
const oddChunk = (name: string, body: Buffer, isPadded: boolean) =>
  Buffer.concat([
    text(name),
    u32(body.length),
    body,
    Buffer.alloc(isPadded ? 1 : 0),
  ]);
const ODD_CHUNKS: Record<string, Buffer> = {
  LIST: Buffer.concat([text("INFOIART"), u32(7), text("Someone")]),
  "ID3 ": Buffer.concat([
    text("ID3\x04\0\0\0\0\0\x11TPE1\0\0\0\x07\0\0\0"),
    text("Artist"),
  ]),
  junk: Buffer.alloc(27, 1),
  data: AUDIO,
};
/** Every order of the chunks, each with and without padding. */
const UNPADDED = ordersOf(Object.keys(ODD_CHUNKS)).flatMap((order) =>
  Array.from({ length: 2 ** order.length }, (_, bits) => {
    const isPadded = order.map((_, i) => ((bits >> i) & 1) === 1);
    const body = Buffer.concat([
      text("WAVE"),
      FORMAT,
      ...order.map((name, i) => oddChunk(name, ODD_CHUNKS[name], isPadded[i])),
    ]);
    return {
      name: order.map((n, i) => n.trim() + (isPadded[i] ? "" : "*")).join(" "),
      file: Buffer.concat([text("RIFF"), u32(body.length), body]),
    };
  }),
);

for (const backend of ["wasi", "emscripten"] as const) {
  // TagLib's list of the chunks was wrong by one byte once it had written one with its
  // padding. The save failed, or put the tag where no program finds it.
  describe(`[${backend}] a WAV with chunks of odd size that lack their padding`, () => {
    it("has its tag and its audio where every program finds them", async () => {
      await useSimpleBackend(backend === "emscripten");
      const wrong: string[] = [];
      // Behind a chunk without padding, no program finds what follows one that has it.
      const readable = UNPADDED.filter(
        ({ name }) => !/\* .*\w+( |$)/.test(name),
      );
      expect(readable).toHaveLength(24 * 5);
      for (const { name, file } of readable) {
        const { bytes: saved } = await applyTags(new Uint8Array(file), {
          title: "New",
        });
        const chunks = chunksOf(saved, false);
        const audio = chunks.filter((chunk) => chunk.name === "data");
        const isRight =
          (await readTags(saved)).title?.[0] === "New" &&
          chunks.filter((chunk) => chunk.name === "ID3 ").length === 1 &&
          chunks.some((c) => c.name === "junk" && c.body.length === 27) &&
          audio.length === 1 &&
          audio[0].body.equals(AUDIO);
        if (!isRight) wrong.push(name);
      }
      expect(wrong).toStrictEqual([]);
    });

    // Both can state more than the file still has.
    it("keeps audio that is cut off", async () => {
      await useSimpleBackend(backend === "emscripten");
      const wrong: number[] = [];
      for (let low = 0; low < 256; low++) {
        const body = Buffer.concat([
          text("WAVE"),
          FORMAT,
          oddChunk("LIST", ODD_CHUNKS.LIST, false),
          text("data"),
          u32(0x12c00 + low),
          AUDIO,
        ]);
        const { bytes: saved } = await applyTags(
          new Uint8Array(Buffer.concat([text("RIFF"), u32(body.length), body])),
          { title: "New" },
        );
        const audio = chunksOf(saved, false).filter(
          (chunk) => chunk.name === "data",
        );
        const isRight =
          (await readTags(saved)).title?.[0] === "New" &&
          audio.length === 1 &&
          audio[0].body.equals(AUDIO);
        if (!isRight) wrong.push(low);
      }
      expect(wrong).toStrictEqual([]);
    });

    // With the first byte of its size, "xdat" reads as "data" where TagLib looks.
    it("does not take the end of another name for the audio", async () => {
      await useSimpleBackend(backend === "emscripten");
      const other = Buffer.alloc(97, 1);
      const body = Buffer.concat([
        text("WAVE"),
        FORMAT,
        oddChunk("junk", Buffer.alloc(1, 1), false),
        oddChunk("xdat", other, false),
        oddChunk("data", AUDIO, false),
      ]);
      const { bytes: saved } = await applyTags(
        new Uint8Array(Buffer.concat([text("RIFF"), u32(body.length), body])),
        { title: "New" },
      );
      const bodyOf = (name: string) =>
        chunksOf(saved, false).find((chunk) => chunk.name === name)?.body;
      expect([
        bodyOf("xdat")?.equals(other),
        bodyOf("data")?.equals(AUDIO),
      ]).toStrictEqual([true, true]);
    });

    it("shows a tag that is cut off", async () => {
      await useSimpleBackend(backend === "emscripten");
      const tag = Buffer.from(ODD_CHUNKS["ID3 "]);
      const padded = Buffer.concat([tag, Buffer.alloc(41)]);
      padded[9] = padded.length - 10;
      const body = Buffer.concat([
        text("WAVE"),
        FORMAT,
        oddChunk("data", AUDIO, false),
        oddChunk("id3 ", padded, false).subarray(0, -20),
      ]);
      const tags = await readTags(
        new Uint8Array(Buffer.concat([text("RIFF"), u32(body.length), body])),
      );
      expect(tags.artist).toStrictEqual(["Artist"]);
    });

    it("keeps the tags of a last chunk that states more than there is", async () => {
      await useSimpleBackend(backend === "emscripten");
      const id3 = Buffer.from(ODD_CHUNKS["ID3 "]);
      const seen = [];
      for (const [isBig, name, tag, over] of [
        [false, "id3 ", id3, 8],
        [false, "id3 ", id3, 1],
        [false, "id3 ", Buffer.concat([id3, Buffer.alloc(40)]), 20],
        [false, "LIST", ODD_CHUNKS.LIST, 8],
        [false, "LIST", ODD_CHUNKS.LIST, 1],
        [true, "ID3 ", id3, 8],
        [true, "ID3 ", id3, 1],
      ] as const) {
        const chunk = (id: string, data: Buffer, size = data.length) =>
          Buffer.concat([
            text(id),
            u32(size, isBig),
            data,
            Buffer.alloc(size === data.length ? size % 2 : 0),
          ]);
        const body = Buffer.concat([
          text(isBig ? "AIFF" : "WAVE"),
          isBig ? COMM : FORMAT,
          chunk(isBig ? "SSND" : "data", AUDIO),
          chunk(name, tag, tag.length + over),
        ]);
        const source = new Uint8Array(
          Buffer.concat([
            text(isBig ? "FORM" : "RIFF"),
            u32(body.length, isBig),
            body,
          ]),
        );
        const { artist } = await readTags(source);
        const { bytes } = await applyTags(source, { title: "New" });
        const saved = await readTags(bytes);
        const audio = chunksOf(bytes, isBig)[1].body;
        seen.push([artist, saved.artist, saved.title, audio.equals(AUDIO)]);
      }
      const isKept = (artist: string) => [[artist], [artist], ["New"], true];
      expect(seen).toStrictEqual([
        ...Array.from({ length: 3 }, () => isKept("Artist")),
        ...Array.from({ length: 2 }, () => isKept("Someone")),
        ...Array.from({ length: 2 }, () => isKept("Artist")),
      ]);
    });

    it("reads a last chunk with the format that lacks its end", async () => {
      await useSimpleBackend(backend === "emscripten");
      const body = Buffer.concat([
        text("WAVE"),
        oddChunk("data", AUDIO, true),
        // The longer form of it, without the last of its two bytes for an extension.
        text("fmt "),
        u32(18),
        FORMAT.subarray(8),
        Buffer.alloc(1),
      ]);
      const source = new Uint8Array(
        Buffer.concat([text("RIFF"), u32(body.length), body]),
      );
      const { bytes } = await applyTags(source, { title: "New" });
      expect([
        (await readProperties(source)).sampleRate,
        (await readProperties(bytes)).sampleRate,
      ]).toStrictEqual([44100, 44100]);
    });

    // TagLib took the first byte of its name for padding where the three behind it and the
    // first one of its size could be a name.
    it("keeps the chunk behind the audio, whatever its size", async () => {
      await useSimpleBackend(backend === "emscripten");
      const id3v1 = Buffer.concat([text("TAGOld"), Buffer.alloc(122)]);
      const wrong: string[] = [];
      for (let size = 24; size < 280; size += 2) {
        const artist = "A".repeat(size - 12);
        const list = Buffer.concat([
          text("INFOIART"),
          u32(artist.length),
          text(artist),
        ]);
        for (const [what, behind] of [
          ["at the end", Buffer.alloc(0)],
          ["in front of ID3v1", id3v1],
        ] as const) {
          const body = Buffer.concat([
            text("WAVE"),
            FORMAT,
            oddChunk("data", AUDIO, false),
            oddChunk("LIST", list, true).subarray(0, 8 + size),
          ]);
          const file = Buffer.concat([
            text("RIFF"),
            u32(body.length),
            body,
            behind,
          ]);
          const before = (await readTags(new Uint8Array(file))).artist?.[0];
          const { bytes: saved } = await applyTags(new Uint8Array(file), {
            title: "New",
          });
          const { title, artist: after } = await readTags(saved);
          const audio = chunksOf(saved, false).find((c) => c.name === "data");
          if (
            before !== artist ||
            after?.[0] !== artist ||
            title?.[0] !== "New" ||
            !audio?.body.equals(AUDIO)
          ) {
            wrong.push(`${size} ${what}`);
          }
        }
      }
      expect(wrong).toStrictEqual([]);
    });
  });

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
      const empty = Buffer.concat([wav(0).subarray(0, -AUDIO.length), LIST]);
      expect((await readTags(empty)).title).toStrictEqual(["Old"]);
      const { bytes } = await applyTags(empty, { title: "New" });
      expect((await readTags(bytes)).title).toStrictEqual(["New"]);
      const audio = chunksOf(bytes, false).filter(
        ({ name }) => name === "data",
      );
      expect(audio.map(({ body }) => body.length)).toStrictEqual([0]);
    });

    it.each([
      ["", AUDIO],
      [" and begins as a chunk", Buffer.concat([EMPTY_CHUNK, AUDIO])],
    ])(
      "shows a tag that was put in front of audio that stated no size%s",
      async (_, audio) => {
        await useSimpleBackend(backend === "emscripten");
        const start = wav(0).subarray(0, -AUDIO.length);
        let bytes: Uint8Array = Buffer.concat([start, LIST, audio]);
        expect((await readTags(bytes)).title).toStrictEqual(["Old"]);
        for (const title of ["New", "Newer"]) {
          ({ bytes } = await applyTags(bytes, { title }));
          expect((await readTags(bytes)).title).toStrictEqual([title]);
          expect(Buffer.from(bytes).includes(AUDIO)).toBe(true);
        }
      },
    );

    it("opens a WAV whose audio reads as more chunks than TagLib takes", async () => {
      await useSimpleBackend(backend === "emscripten");
      const audio = Buffer.concat([
        ...Array.from({ length: 50_001 }, () => EMPTY_CHUNK),
        AUDIO,
      ]);
      const file = Buffer.concat([wav(0).subarray(0, -AUDIO.length), audio]);
      const { bytes } = await applyTags(file, { title: "T" });
      expect((await readTags(bytes)).title).toStrictEqual(["T"]);
      const [data] = chunksOf(bytes, false).filter(
        ({ name }) => name === "data",
      );
      expect(data.body.equals(audio)).toBe(true);
    });

    it("shows the tag of an RF64 with two faults, the later one found first", async () => {
      await useSimpleBackend(backend === "emscripten");
      const file = Buffer.concat([
        text("RF64"),
        u32(0xffffffff),
        text("WAVE"),
        ds64(12),
        FORMAT,
        // To TagLib, the chunks end at such a name.
        text("\0\0\0\0"),
        u32(4),
        text("abcd"),
        LIST,
        text("data"),
        u32(0x7ffff000),
        AUDIO,
      ]);
      expect((await readTags(file)).title).toStrictEqual(["Old"]);
      expect((await readProperties(file)).sampleRate).toBe(44100);
    });

    it("shows the tag of an RF64 without any audio", async () => {
      await useSimpleBackend(backend === "emscripten");
      const file = rf64(0xffffffff, 0).subarray(0, -AUDIO.length);
      const { bytes } = await applyTags(file, { title: "T" });
      expect((await readTags(bytes)).title).toStrictEqual(["T"]);
    });

    // An odd chunk has a byte of padding behind it.
    it.each([
      ["states none", rf64(0, AUDIO.length), 0xffffffff],
      ["states too little", rf64(9, AUDIO.length), 0xffffffff],
      ["states too much", rf64(90_000, AUDIO.length), 0xffffffff],
      [
        "has a short ds64",
        withShortDs64(0xffffffff, AUDIO.length),
        AUDIO.length,
      ],
    ])(
      "goes by the size in ds64 where the audio of an RF64 %s",
      async (_, start, beside) => {
        await useSimpleBackend(backend === "emscripten");
        const file = Buffer.concat([start, Buffer.alloc(1), LIST]);
        expect((await readTags(file)).title).toStrictEqual(["Old"]);
        const { bytes } = await applyTags(file, { title: "New" });
        expect((await readTags(bytes)).title).toStrictEqual(["New"]);
        const audio = chunksOf(bytes, false).filter(
          ({ name }) => name === "data",
        );
        expect(audio.map(({ body }) => body)).toStrictEqual([AUDIO]);
        // Some programs go by the size beside the audio.
        const sizeAt = start.length - AUDIO.length - 4;
        expect(Buffer.from(bytes).readUInt32LE(sizeAt)).toBe(beside);
      },
    );

    it("keeps the chunks behind a WAV without any audio, and what is behind them", async () => {
      await useSimpleBackend(backend === "emscripten");
      const cue = Buffer.concat([text("cue "), u32(4), Buffer.alloc(4)]);
      const start = wav(0).subarray(0, -AUDIO.length);
      const file = Buffer.concat([start, cue, text("stray bytes")]);
      u32(start.length + cue.length - 8).copy(file, 4);
      const { bytes } = await applyTags(file, { title: "T" });
      expect(chunksOf(bytes, false).slice(1, 4)).toStrictEqual([
        { name: "data", body: Buffer.alloc(0) },
        { name: "cue ", body: Buffer.alloc(4) },
        expect.objectContaining({ name: "ID3 " }),
      ]);
      expect(Buffer.from(bytes).subarray(-11)).toStrictEqual(
        text("stray bytes"),
      );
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

const id3v1 = (title: string) => {
  const tag = Buffer.alloc(128);
  tag.write(`TAG${title}`, 0, "latin1");
  return tag;
};
const APE_FOOTER = Buffer.concat([
  text("APETAGEX"),
  u32(2000),
  u32(32),
  Buffer.alloc(16),
]);
const TAILS: [string, Buffer][] = [
  ["an ID3v1 tag", id3v1("Kiss me")],
  ["an ID3v1 tag with a title of one letter", id3v1("A")],
  ["an APEv2 tag", APE_FOOTER],
  ["text", text("some text that another program put behind the file")],
];
/** A whole file: its audio and the file state the sizes that they have. */
const wholeFile = (isBig: boolean, audio = AUDIO.subarray(1), first = "") => {
  const empty = (isBig ? aiff : wav)(audio.length).subarray(0, -AUDIO.length);
  const file = Buffer.concat([
    empty.subarray(0, 12),
    text(first),
    empty.subarray(12),
    audio,
  ]);
  u32(file.length - 8, isBig).copy(file, 4);
  return file;
};

for (const backend of ["wasi", "emscripten"] as const) {
  describe.each([
    ["WAV", false],
    ["AIFF", true],
  ])(`[${backend}] %s: what is no chunk to TagLib`, (_, isBig) => {
    it.each(TAILS)("keeps %s behind the last chunk", async (_, tail) => {
      await useSimpleBackend(backend === "emscripten");
      // With an odd size, the first byte behind the audio can pass for padding.
      for (const [audio, isCounted] of [
        [AUDIO.subarray(1), false],
        [AUDIO, false],
        [AUDIO, true],
      ] as const) {
        const file = Buffer.concat([wholeFile(isBig, audio), tail]);
        if (isCounted) u32(file.length - 8, isBig).copy(file, 4);
        let bytes: Uint8Array = file;
        for (const title of ["First", "A longer title ".repeat(100), "Last"]) {
          ({ bytes } = await applyTags(bytes, { title }));
          expect((await readTags(bytes)).title).toStrictEqual([title]);
          expect(Buffer.from(bytes).subarray(-tail.length)).toStrictEqual(tail);
          expect(Buffer.from(bytes).includes(audio)).toBe(true);
        }
      }
    });

    it("changes none of the samples behind a size that is too small", async () => {
      await useSimpleBackend(backend === "emscripten");
      const samples = Buffer.concat([text("loudloud"), AUDIO]);
      const file = Buffer.concat([wholeFile(isBig), samples]);
      const { bytes } = await applyTags(file, { title: "T" });
      expect((await readTags(bytes)).title).toStrictEqual(["T"]);
      expect(Buffer.from(bytes).subarray(-samples.length)).toStrictEqual(
        samples,
      );
    });

    it("takes no samples for a chunk that lacks a byte", async () => {
      await useSimpleBackend(backend === "emscripten");
      const samples = Buffer.concat([
        text("cue "),
        u32(33, isBig),
        Buffer.alloc(32, 1),
      ]);
      const file = isBig ? aiff(0) : wav(0);
      const at = file.length - AUDIO.length;
      const before = Buffer.concat([file.subarray(0, at), samples]);
      u32(before.length - 8, isBig).copy(before, 4);
      const { bytes } = await applyTags(before, { title: "T" });
      const audio = chunksOf(bytes, isBig).find(
        ({ name }) => name === (isBig ? "SSND" : "data"),
      );
      expect(audio?.body.subarray(-samples.length)).toStrictEqual(samples);
    });

    it.each([
      ["2 bytes", 2],
      ["12 bytes", 12],
    ])(
      "keeps the chunks behind the audio in a file that lacks %s",
      async (_, cut) => {
        await useSimpleBackend(backend === "emscripten");
        const audio = Buffer.concat([
          text(isBig ? "SSND" : "data"),
          u32(4000, isBig),
          AUDIO.subarray(1),
        ]);
        const format = isBig ? COMM : FORMAT;
        const note = Buffer.concat([
          text("NOTE"),
          u32(20, isBig),
          text("20 characters of it."),
        ]);
        const start = wholeFile(isBig).subarray(0, 12);
        const file = Buffer.concat([start, audio, format, note]);
        u32(file.length - 8, isBig).copy(file, 4);
        const { bytes } = await applyTags(file.subarray(0, -cut), {
          title: "T",
        });
        const after = Buffer.from(bytes);
        const inside = after.subarray(
          0,
          8 + (isBig ? after.readUInt32BE(4) : after.readUInt32LE(4)),
        );
        // A chunk that lacks more stays behind the tag, as it is.
        const names = cut === 2 ? ["NOTE"] : [];
        expect(chunksOf(inside, isBig).map(({ name }) => name)).toEqual([
          isBig ? "SSND" : "data",
          isBig ? "COMM" : "fmt ",
          ...names,
          "ID3 ",
          ...(isBig ? [] : ["LIST", "CSET"]),
        ]);
        expect(after.includes(note.subarray(8, -cut))).toBe(true);
        expect((await readTags(bytes)).title).toStrictEqual(["T"]);
        const properties = await readProperties(bytes);
        expect(properties?.sampleRate).toBe(44100);
      },
    );

    it.each([
      ["a NUL in its name", "ab\0\0"],
      ["an empty name", "\0\0\0\0"],
    ])("reads on behind a first chunk with %s", async (_, name) => {
      await useSimpleBackend(backend === "emscripten");
      const first = `${name}${u32(4, isBig).toString("latin1")}abcd`;
      const file = wholeFile(isBig, undefined, first.repeat(2));
      const { bytes } = await applyTags(file, { title: "T" });
      expect((await readTags(bytes)).title).toStrictEqual(["T"]);
      // All but the size of the file is as it was, and the tag is behind it.
      expect(Buffer.from(bytes).subarray(8, file.length)).toStrictEqual(
        file.subarray(8),
      );
    });

    it("refuses an edit where no chunk can be read", async () => {
      await useSimpleBackend(backend === "emscripten");
      const file = Buffer.concat([
        wholeFile(isBig).subarray(0, 12),
        Buffer.alloc(3000, 0xff),
      ]);
      await expectRejects(
        () => applyTags(file, { title: "T" }),
        "SAVE_REFUSED",
        "unreadable-chunks: The save was refused: The first chunk",
      );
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

    // Loud samples at the size that SoX states can read as a chunk.
    it("of a WAV that SoX wrote to a pipe stays whole where it looks like a chunk", () => {
      const sox = 0x7ffff000;
      const start = wav(sox);
      start.writeUInt32LE(sox + 36, 4);
      const audioSize = 2 ** 31 + 300_000;
      return inLargeFile(
        start,
        async (path) => {
          const file = await open(path, "r+");
          await file.write(EMPTY_CHUNK, 0, EMPTY_CHUNK.length, 44 + sox);
          await file.close();
          await applyTagsToFile(path, { title: "T" });
          expect((await partOf(path, 40, 4)).readUInt32LE()).toBe(audioSize);
        },
        audioSize,
      );
    });

    it("of exactly the size that SoX states keeps the chunk behind it", () => {
      const sox = 0x7ffff000;
      const start = wav(sox);
      start.writeUInt32LE(sox + 36, 4); // the program that added it left this as it was
      return inLargeFile(
        start,
        async (path) => {
          const file = await open(path, "r+");
          await file.write(LIST, 0, LIST.length, 44 + sox);
          await file.close();
          expect((await readTags(path)).title).toStrictEqual(["Old"]);
          await applyTagsToFile(path, { title: "T" });
          expect((await readTags(path)).title).toStrictEqual(["T"]);
          expect((await partOf(path, 40, 4)).readUInt32LE()).toBe(sox);
        },
        sox,
      );
    });

    it("of an odd size near that of SoX does not take its padding for audio", () => {
      const audioSize = 0x7ffff000 - 1;
      return inLargeFile(
        wav(audioSize),
        async (path) => {
          await applyTagsToFile(path, { title: "T" });
          expect((await partOf(path, 40, 4)).readUInt32LE()).toBe(audioSize);
          expect((await readTags(path)).title).toStrictEqual(["T"]);
        },
        audioSize + 1,
      );
    });

    // Players go by it: they play only the start, or find no tag, where it has wrapped.
    it.each([
      ["a WAV", wav(FULL - 299), false],
      ["an AIFF", aiff(FULL - 299), true],
    ])(
      "of %s that a tag takes past 4 GB: the file states the largest size",
      (_, start, isBig) =>
        inLargeFile(
          start,
          async (path) => {
            for (const title of ["T".repeat(1000), "Second"]) {
              await applyTagsToFile(path, { title });
              expect((await readTags(path)).title).toStrictEqual([title]);
              const whole = await partOf(path, 4, 4);
              expect(isBig ? whole.readUInt32BE() : whole.readUInt32LE()).toBe(
                FULL - 8,
              );
            }
          },
          FULL - 299,
        ),
    );

    it.each([
      ["from a pipe", wav(FULL)],
      ["that never got its size", wav(0)],
      ["whose size lacks the 4 GB that do not fit", wav(AUDIO_SIZE - 2 ** 32)],
      ["whose size also counts the header", wav(AUDIO_SIZE - 2 ** 32 + 36)],
    ])(
      "of a WAV %s can be read, but not saved: it cannot state the size",
      (_, start) =>
        inLargeFile(start, async (path, size) => {
          expect((await readTags(path)).title).toBeUndefined();
          await expectRejects(
            () => applyTagsToFile(path, { title: "T" }),
            "SAVE_REFUSED",
            "audio-too-large: The save was refused: ",
          );
          expect((await stat(path)).size).toBe(size);
        }),
    );
  },
);
