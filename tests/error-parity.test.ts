/**
 * @fileoverview The same failure gives the same error on both backends (ADR-011): the
 * code, the category, the path and the error of the system behind it.
 */
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { isTagLibError, TagLibError } from "../src/errors.ts";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { FIXTURE_PATH, twoFormats } from "./shared-fixtures.ts";
import { cppOf } from "./wasi-test-helpers.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "taglib-errors-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** What a caller can tell of the error that `run` ends with. */
async function told(run: () => unknown) {
  try {
    await run();
  } catch (error) {
    if (!isTagLibError(error)) return `not a TagLibError: ${String(error)}`;
    const { code, category, path, details } = error as TagLibError;
    const cause = (error.cause as { code?: string } | undefined)?.code;
    return {
      code,
      category,
      details,
      ...(path !== undefined ? { path } : {}),
      ...(cause !== undefined ? { cause } : {}),
    };
  }
  return "no error";
}

describe("opening a file", () => {
  for (const backend of BACKENDS) {
    const open = async (input: Parameters<TagLib["open"]>[0]) =>
      await told(async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        (await tl.open(input)).dispose();
      });

    it(`[${backend}] says that data is no audio`, async () => {
      expect([
        await open(new Uint8Array(5000).fill(7)),
        await open(new Uint8Array(0)),
        await open(await twoFormats()),
      ]).toStrictEqual([
        {
          code: "INVALID_FORMAT",
          category: "input",
          details: { bufferSize: 5000 },
        },
        {
          code: "INVALID_FORMAT",
          category: "input",
          details: { bufferSize: 0 },
        },
        { code: "AMBIGUOUS_FORMAT", category: "input", details: {} },
      ]);
    });

    // TagLib looks for the first frame of an MP3 further on when a name says MP3.
    it(`[${backend}] advises a file name only where one was not given and may help`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const mp3 = new Uint8Array([
        ...new Uint8Array(1100).fill(0x55),
        ...(await readFile("lib/taglib/tests/data/xing.mp3")),
      ]);
      const junk = new Uint8Array(3000).fill(0x55);
      const outcome = async (input: Parameters<TagLib["open"]>[0]) => {
        try {
          using file = await tl.open(input);
          return file.getFormat();
        } catch (error) {
          const { message } = error as Error;
          return message.includes("{ name, data }") ? "advice" : "no advice";
        }
      };
      expect({
        bytes: await outcome(mp3),
        named: await outcome({ name: "a.mp3", data: mp3 }),
        file: await outcome(new File([mp3], "a.mp3")),
        namedJunk: await outcome({ name: "a.mp3", data: junk }),
        junkFile: await outcome(new File([junk], "a.mp3")),
        empty: await outcome(new Uint8Array(0)),
      }).toStrictEqual({
        bytes: "advice",
        named: "MP3",
        file: "MP3",
        namedJunk: "no advice",
        junkFile: "no advice",
        empty: "no advice",
      });
    });

    it(`[${backend}] tells a file that is no audio from one it cannot read`, async () => {
      const noAudio = join(dir, `noise-${backend}.mp3`);
      const locked = join(dir, `locked-${backend}.mp3`);
      const missing = join(dir, "missing.mp3");
      await writeFile(noAudio, new Uint8Array(5000).fill(7));
      await writeFile(locked, await readFile(FIXTURE_PATH.mp3));
      await chmod(locked, 0);
      const file = { category: "file", details: {} };
      expect([
        await open(noAudio),
        await open(missing),
        await open(dir),
      ]).toStrictEqual([
        {
          code: "INVALID_FORMAT",
          category: "input",
          details: { bufferSize: 5000 },
          path: noAudio,
        },
        { ...file, code: "FILE_NOT_FOUND", path: missing, cause: "ENOENT" },
        { ...file, code: "IO_FAILED", path: dir, cause: "EISDIR" },
      ]);
      // The superuser may read every file.
      if (process.getuid?.() !== 0 && process.platform !== "win32") {
        expect(await open(locked)).toStrictEqual({
          ...file,
          code: "PERMISSION_DENIED",
          path: locked,
          cause: "EACCES",
        });
      }
    });
  }
});

describe("a value that the file cannot take", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] says INVALID_ARGUMENT, and names the argument`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        expect([
          await told(() => file.setMP4Item("tmpo", "abc")),
          await told(() => file.setMP4Item("trkn", "70000")),
        ]).toStrictEqual(
          Array(2).fill({
            code: "INVALID_ARGUMENT",
            category: "argument",
            details: { argument: "value" },
          }),
        );
        // Text such as "undefined" is no title that anybody asked for.
        const title = file.getProperty("title");
        for (const value of [undefined, null, NaN, {}, ["x"]]) {
          expect([
            await told(() => file.setProperty("title", value as string)),
            file.getProperty("title"),
          ]).toStrictEqual([
            {
              code: "INVALID_ARGUMENT",
              category: "argument",
              details: { argument: "value" },
            },
            title,
          ]);
        }
      } finally {
        file.dispose();
      }
    });
  }
});

const PICTURE = {
  mimeType: "image/png",
  data: new Uint8Array(8),
  type: "FrontCover",
  description: "",
};

/** Arguments with which each method of a file does something. */
const CALLS: Record<string, readonly unknown[]> = {
  getFormat: [],
  isFormat: ["MP3"],
  tag: [],
  audioProperties: [],
  properties: [],
  setProperties: [{ title: ["x"] }],
  getProperty: ["title"],
  setProperty: ["title", "x"],
  removeProperty: ["title"],
  isMP4: [],
  getMP4Item: ["cpil"],
  setMP4Item: ["cpil", "1"],
  removeMP4Item: ["cpil"],
  getMP4FreeformItems: [],
  setMP4FreeformItems: [
    [{ mean: "com.apple.iTunes", name: "x", type: "text", value: "x" }],
  ],
  save: [],
  saveToFile: ["never-written.mp3"],
  getFileBuffer: [],
  mediaChecksum: [],
  getPictures: [],
  setPictures: [[]],
  addPicture: [PICTURE],
  replacePictureByType: [PICTURE],
  removePictures: [],
  getChapters: [],
  setChapters: [[]],
  getSynchronizedLyrics: [],
  setSynchronizedLyrics: [[]],
  getEventTimingCodes: [],
  setEventTimingCodes: [null],
  getBext: [],
  setBext: [null],
  getBextData: [],
  setBextData: [null],
  getIxml: [],
  setIxml: [null],
  getRatings: [],
  setRatings: [[]],
  getRating: [],
  setRating: [0.5],
  getLyrics: [],
  setLyrics: [[]],
  hasId3Tags: [],
  stripId3Tags: [],
  getId3v2Frames: [],
  setId3v2Frames: ["TXXX", []],
  removeId3v2Frames: ["TXXX"],
};
/** Ends the use of a file, asks for its state, or is private. */
const NO_LIVE_CALL = [
  "constructor",
  "dispose",
  "isValid",
  "replayHandle",
  "saveBufferInMemory",
  "performSaveToFile",
  "enqueueSave",
];

const methodsOf = (file: object): string[] => {
  const names = new Set<string>();
  let proto = Object.getPrototypeOf(file) as object;
  while (proto !== Object.prototype) {
    for (const [name, { value }] of Object.entries(
      Object.getOwnPropertyDescriptors(proto),
    )) {
      if (typeof value === "function") names.add(name);
    }
    proto = Object.getPrototypeOf(proto) as object;
  }
  return [...names];
};

const TAG_CALLS: Record<string, readonly unknown[]> = {
  setTitle: ["x"],
  setArtist: ["x"],
  setAlbum: ["x"],
  setComment: ["x"],
  setGenre: ["x"],
  setYear: [2000],
  setTrack: [1],
};

describe("a file that is no longer usable", () => {
  for (const backend of BACKENDS) {
    for (const [name, code, end] of [
      [
        "a failed save",
        "HANDLE_INVALIDATED",
        (file: AudioFile) =>
          (
            file as unknown as { handle: { invalidate(): void } }
          ).handle.invalidate(),
      ],
      ["dispose()", "HANDLE_DISPOSED", (file: AudioFile) => file.dispose()],
    ] as const) {
      it(`[${backend}] every call after ${name} says ${code}`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(
          new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
        );
        const tag = file.tag();
        file.audioProperties();
        const methods = methodsOf(file).filter(
          (method) => !NO_LIVE_CALL.includes(method),
        );
        end(file);
        const call = (
          target: object,
          method: string,
          args: readonly unknown[],
        ) =>
          (target as Record<string, (...a: unknown[]) => unknown>)[method](
            ...args,
          );
        const wrong: Record<string, unknown> = {};
        for (const method of methods) {
          const error = await told(() =>
            call(file, method, CALLS[method] ?? []),
          );
          if (typeof error === "string" || error.code !== code) {
            wrong[method] = error;
          }
        }
        for (const [method, args] of Object.entries(TAG_CALLS)) {
          const error = await told(() => call(tag, method, args));
          if (typeof error === "string" || error.code !== code) {
            wrong[`tag().${method}`] = error;
          }
        }
        file.dispose();
        expect({
          unknown: methods.filter((method) => !(method in CALLS)),
          wrong,
        }).toStrictEqual({ unknown: [], wrong: {} });
      });
    }
  }
});

describe("a trap of the Wasm module", () => {
  const trap = async (run: () => unknown) => {
    try {
      await run();
    } catch (error) {
      const { code, cause } = error as TagLibError;
      return { code, trapped: cause instanceof WebAssembly.RuntimeError };
    }
    return undefined;
  };
  const expected = { code: "INTERNAL", trapped: true };

  it.each(BACKENDS)(
    "[%s] is INTERNAL, with the trap as its cause",
    async (type) => {
      const cpp = cppOf(await TagLib.initialize({ forceWasmType: type }));
      expect(
        await trap(() => cpp.tl_live_open_buffer(0xfffffff0, 4096, 0)),
      ).toStrictEqual(expected);
    },
  );
});

describe("a TagLib object that JavaScript makes itself", () => {
  it("is refused, because only initialize() has a Wasm module", async () => {
    const Constructor = TagLib as unknown as new (module: unknown) => TagLib;
    expect(await told(() => new Constructor({}))).toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { argument: "module" },
    });
  });
});
