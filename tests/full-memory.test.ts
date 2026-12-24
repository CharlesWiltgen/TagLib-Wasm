/**
 * What a full Wasm memory does to an edit and to a read (taglib-mfmy.137). Every call
 * has to notice that it got no memory. The Emscripten backend had calls that did not:
 * they wrote over the static data of the module, and another open file was then saved
 * with wrong data and without an error.
 */
import { readFile } from "node:fs/promises";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { type AudioFile, TagLib } from "../src/index.ts";
import { isTagLibError } from "../src/errors.ts";
import type { TagLibModule, WasmFileHandle } from "../src/wasm.ts";
import { FIXTURE_PATH, type Format } from "./shared-fixtures.ts";

const LONG = "L".repeat(12_000);
const BYTES = new Uint8Array(12_000).fill(0x4c);
const COVER = {
  mimeType: "image/png",
  data: BYTES,
  type: "FrontCover",
  description: LONG,
} as const;

type Call = readonly [Format, (file: AudioFile) => unknown];

const EDITS: Record<string, Call> = {
  setProperties: ["flac", (f) => f.setProperties({ lyrics: LONG })],
  setProperty: ["ogg", (f) => f.setProperty("title", LONG)],
  setMP4Item: ["m4a", (f) => f.setMP4Item("©lyr", LONG)],
  removeMP4Item: ["m4a", (f) => f.removeMP4Item(`----:com.apple:${LONG}`)],
  setMP4FreeformItems: [
    "m4a",
    (f) =>
      f.setMP4FreeformItems([
        { mean: "com.example", name: "LONG", type: "utf8", value: LONG },
      ]),
  ],
  setPictures: ["mp3", (f) => f.setPictures([COVER])],
  addPicture: ["flac", (f) => f.addPicture(COVER)],
  "setChapters of an MP3": [
    "mp3",
    (f) => f.setChapters([{ startTimeMs: 0, endTimeMs: 9, title: LONG }]),
  ],
  "setChapters of an M4A": [
    "m4a",
    (f) => f.setChapters([{ startTimeMs: 0, title: LONG }]),
  ],
  setSynchronizedLyrics: [
    "mp3",
    (f) =>
      f.setSynchronizedLyrics([
        { language: "eng", lines: [{ timeMs: 0, text: LONG }] },
      ]),
  ],
  setEventTimingCodes: [
    "mp3",
    (f) =>
      f.setEventTimingCodes({
        events: Array.from({ length: 2000 }, (_, i) => ({
          timeMs: i,
          type: 2,
        })),
      }),
  ],
  setBextData: ["wav", (f) => f.setBextData(BYTES)],
  setIxml: ["flac", (f) => f.setIxml(LONG)],
  setRatings: ["mp3", (f) => f.setRatings([{ rating: 0.4, email: LONG }])],
  setId3v2Frames: ["mp3", (f) => f.setId3v2Frames("PRIV", [BYTES])],
  setLyrics: ["mp3", (f) => f.setLyrics([{ text: LONG }])],
};

const READS: Record<string, Call> = {
  properties: ["ogg", (f) => f.properties()],
  audioProperties: ["mp3", (f) => f.audioProperties()],
  getMP4Item: ["m4a", (f) => f.getMP4Item("©lyr")],
  getMP4FreeformItems: ["m4a", (f) => f.getMP4FreeformItems()],
  getPictures: ["mp3", (f) => f.getPictures()],
  getChapters: ["mp3", (f) => f.getChapters()],
  getSynchronizedLyrics: ["mp3", (f) => f.getSynchronizedLyrics()],
  getIxml: ["flac", (f) => f.getIxml()],
  getRatings: ["mp3", (f) => f.getRatings()],
  getId3v2Frames: ["mp3", (f) => f.getId3v2Frames()],
};

/**
 * Take all memory there is, except for one block of `spare` bytes. Gives back what it
 * took when disposed of.
 */
function fillMemory(taglib: TagLib, spare: number): Disposable {
  const { module } = taglib as unknown as { module: TagLibModule };
  const reserved = spare > 0 ? module._malloc(spare) : 0;
  const taken: number[] = [];
  for (let size = 2 ** 30; size >= 8; size /= 2) {
    for (let at = module._malloc(size); at !== 0; at = module._malloc(size)) {
      taken.push(at);
    }
  }
  if (reserved !== 0) module._free(reserved);
  return {
    [Symbol.dispose]: () => taken.forEach((at) => module._free(at)),
  };
}

function codeOf(run: () => unknown): string {
  try {
    run();
    return "none";
  } catch (error) {
    return isTagLibError(error) ? error.code : String(error);
  }
}

/** The bytes of a file after the edits of an unconcerned caller. */
function saved(file: AudioFile): Buffer {
  file.setProperties({ title: "New title", comment: "c", genre: "Rock" });
  file.setRating(0.8);
  file.save();
  return Buffer.from(file.getFileBuffer());
}

describe.each(["wasi", "emscripten"] as const)("[%s] full memory", (type) => {
  const seeds = new Map<Format, Uint8Array>();
  // A module of its own for each test: one with damaged memory fails them all.
  let taglib: TagLib;
  let expected: Buffer;

  beforeEach(async () => {
    taglib = await TagLib.initialize({ forceWasmType: type });
    using file = await taglib.open(seeds.get("flac")!);
    expected = saved(file);
  });

  beforeAll(async () => {
    for (const format of ["mp3", "flac", "m4a", "ogg", "wav"] as const) {
      const bytes = new Uint8Array(await readFile(FIXTURE_PATH[format]));
      seeds.set(format, bytes);
    }
  });

  async function run([format, call]: Call, spare: number) {
    using file = await taglib.open(seeds.get(format)!);
    // The next read asks the C++ code again.
    file.setProperty("artist", "A");
    using other = await taglib.open(seeds.get("flac")!);
    let code: string;
    {
      using _ = fillMemory(taglib, spare);
      code = codeOf(() => call(file));
    }
    return { code, other: saved(other).equals(expected) };
  }

  // Nothing left, and room for the payload but not for what is made of it.
  describe.each([0, 200, 1000, 5000, 13_000, 30_000])(
    "but for %i bytes",
    (spare) => {
      it.each(Object.entries(EDITS))("%s", async (_, edit) => {
        expect(await run(edit, spare)).toStrictEqual({
          code: "OUT_OF_MEMORY",
          other: true,
        });
      });
    },
  );

  it.each([0, 200, 1000, 5000])("save but for %i bytes", async (spare) => {
    using file = await taglib.open(seeds.get("flac")!);
    file.setProperty("lyrics", LONG);
    using other = await taglib.open(seeds.get("flac")!);
    let code: string;
    {
      using _ = fillMemory(taglib, spare);
      code = codeOf(() => file.save());
    }
    expect({ code, other: saved(other).equals(expected) }).toStrictEqual({
      code: "OUT_OF_MEMORY",
      other: true,
    });
  });

  it("getFileBuffer needs none", async () => {
    using file = await taglib.open(seeds.get("flac")!);
    saved(file);
    using _ = fillMemory(taglib, 0);
    expect(Buffer.from(file.getFileBuffer()).equals(expected)).toBe(true);
  });

  // A Uint8Array that only says it is so long: the room is asked for before any is copied.
  it.each([2 ** 31, 3 * 2 ** 30, 2 ** 32 - 100, 2 ** 32 + 10])(
    "open of %i bytes",
    async (length) => {
      using other = await taglib.open(seeds.get("flac")!);
      const audio = new Uint8Array(16);
      Object.defineProperties(audio, {
        length: { value: length },
        byteLength: { value: length },
      });
      const failure = await taglib.open(audio, { partial: false }).then(
        () => "none",
        (error: { code?: string }) => error.code,
      );
      expect({
        failure,
        other: saved(other).equals(expected),
      }).toStrictEqual({ failure: "OUT_OF_MEMORY", other: true });
    },
  );

  it("a refused open gives its room back", async () => {
    const { module } = taglib as unknown as { module: TagLibModule };
    const like = module.createFileHandle();
    like.loadFromBuffer(seeds.get("flac")!);
    const native = (like as WasmFileHandle).nativeClass?.();
    like.destroy();
    const file = module.createFileHandle() as WasmFileHandle;
    const big = new Uint8Array(100 * 2 ** 20);
    expect(codeOf(() => file.loadFromBufferLike?.(big, native))).not.toBe(
      "none",
    );
    const heap = module.HEAPU8.length;
    module._free(module._malloc(90 * 2 ** 20));
    expect(module.HEAPU8.length).toBe(heap);
  });

  it.each(Object.entries(READS))("%s", async (_, read) => {
    expect(await run(read, 0)).toStrictEqual({
      code: "OUT_OF_MEMORY",
      other: true,
    });
  });

  it("open", async () => {
    using other = await taglib.open(seeds.get("flac")!);
    {
      using _ = fillMemory(taglib, 0);
      const failure = await taglib.open(seeds.get("mp3")!).then(
        () => "none",
        (error: { code?: string }) => error.code,
      );
      expect(failure).toBe("OUT_OF_MEMORY");
    }
    expect(saved(other).equals(expected)).toBe(true);
  });
});
