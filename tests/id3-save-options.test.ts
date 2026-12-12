/**
 * MP3 save options (taglib-oxav): ID3v2 version targeting and ID3v1 control.
 *
 * Both are TagLib save() parameters that taglib-wasm previously hardcoded
 * (v2.4 + ID3v1 duplicate sync). The tests assert the on-disk shape directly —
 * the ID3v2 header version byte, ID3v1's trailing TAG block, and the frame
 * IDs after a v2.3 downgrade — so they mean the same thing on both backends.
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { cleanupTempFiles, createTempFile } from "./test-utils.ts";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import type { SaveOptions } from "../src/types/save-options.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

const taglibs = {} as Record<Backend, TagLib>;

beforeAll(async () => {
  for (const backend of BACKENDS) {
    taglibs[backend] = await TagLib.initialize({ forceWasmType: backend });
  }
});

afterAll(cleanupTempFiles);

async function tempMp3(): Promise<string> {
  const src = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const tmp = await createTempFile(".mp3");
  await writeFile(tmp, src);
  return tmp;
}

/** ID3v2 version from the leading header ("ID3" + version byte). */
function id3v2Version(buf: Uint8Array): number {
  expect(String.fromCharCode(buf[0], buf[1], buf[2])).toStrictEqual("ID3");
  return buf[3];
}

/** The trailing ID3v1 block, when present. */
function id3v1(
  buf: Uint8Array,
): { title: string; artist: string; album: string } | undefined {
  if (buf.length < 128) return undefined;
  const tag = buf.subarray(buf.length - 128);
  if (
    tag[0] !== 0x54 /* T */ ||
    tag[1] !== 0x41 /* A */ ||
    tag[2] !== 0x47 /* G */
  ) {
    return undefined;
  }
  const text = new TextDecoder("latin1");
  const field = (start: number, length: number) =>
    text
      .decode(tag.subarray(start, start + length))
      .replace(/\0+$/, "")
      .trimEnd();
  return {
    title: field(3, 30),
    artist: field(33, 30),
    album: field(63, 30),
  };
}

/** The fixture plus a distinct ID3v1 block (the fixture itself has none). */
function withId3v1(source: Uint8Array): {
  seed: Uint8Array;
  block: Uint8Array;
} {
  const text = new TextEncoder();
  const block = new Uint8Array(128);
  block.set(text.encode("TAG"), 0);
  block.set(text.encode("V1Title"), 3);
  block.set(text.encode("V1Artist"), 33);
  block.set(text.encode("V1Album"), 63);
  block.set(text.encode("V1Comment"), 97);
  block[127] = 17;
  const seed = new Uint8Array(source.length + block.length);
  seed.set(source);
  seed.set(block, source.length);
  return { seed, block };
}

interface Step {
  title: string;
  year?: number;
  options?: SaveOptions;
}

/** Apply each step to a fresh fixture copy, saving between steps. */
async function saveSteps(
  backend: Backend,
  steps: readonly Step[],
): Promise<Uint8Array> {
  const path = await tempMp3();
  const file = await taglibs[backend].open(path);
  let buf: Uint8Array;
  try {
    for (const step of steps) {
      file.tag().setTitle(step.title);
      if (step.year !== undefined) file.tag().setYear(step.year);
      expect(file.save(step.options), `${backend}: save failed`).toStrictEqual(
        true,
      );
    }
    buf = file.getFileBuffer();
  } finally {
    file.dispose();
    await rm(path).catch(() => {});
  }
  return buf;
}

async function readTitle(backend: Backend, buf: Uint8Array): Promise<string> {
  const file = await taglibs[backend].open(buf);
  try {
    return file.tag().title ?? "";
  } finally {
    file.dispose();
  }
}

describe("MP3 save options (taglib-oxav)", () => {
  for (const backend of BACKENDS) {
    it(`defaults to ID3v2.4 and ID3v1 sync [${backend}]`, async () => {
      const buf = await saveSteps(backend, [{ title: "Default Title" }]);
      expect(id3v2Version(buf)).toStrictEqual(4);
      expect(id3v1(buf)?.title).toStrictEqual("Default Title");
    });

    it(`writes ID3v2.3 on request [${backend}]`, async () => {
      const buf = await saveSteps(backend, [
        { title: "V23 Title", year: 2024, options: { id3v2Version: 3 } },
      ]);
      expect(id3v2Version(buf)).toStrictEqual(3);

      // Assert the on-disk frames, not the reparse: TagLib upgrades v2.3
      // frames back to their v2.4 names in memory, so TYER would read as TDRC.
      const text = new TextDecoder("latin1").decode(buf);
      expect(text.includes("TYER")).toStrictEqual(true);
      expect(text.includes("TDRC")).toStrictEqual(false);
    });

    it(`keeps an existing ID3v1 tag untouched [${backend}]`, async () => {
      const buf = await saveSteps(backend, [
        { title: "First Title" },
        { title: "Second Title", options: { id3v1: "keep" } },
      ]);
      expect(id3v1(buf)?.title).toStrictEqual("First Title");
      expect(await readTitle(backend, buf)).toStrictEqual("Second Title");
    });

    // Baseline at the base commit: the keep mask already excluded ID3v1. It
    // pins that a delta write plus "keep" leaves the whole trailing block
    // byte-for-byte alone, distinct fields included.
    it(`keeps a distinct ID3v1 block byte-identical under keep [${backend}]`, async () => {
      const source = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
      const { seed, block } = withId3v1(source);
      const file = await taglibs[backend].open(seed);
      try {
        file.tag().setTitle("Second Title");
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        const buf = file.getFileBuffer();
        expect(file.tag().title).toStrictEqual("Second Title");
        expect(buf.subarray(buf.length - 128)).toStrictEqual(block);
      } finally {
        file.dispose();
      }
    });

    it(`updates ID3v1 on an explicit write [${backend}]`, async () => {
      const buf = await saveSteps(backend, [
        { title: "First Title" },
        { title: "Second Title", options: { id3v1: "write" } },
      ]);
      expect(id3v1(buf)?.title).toStrictEqual("Second Title");
    });

    it(`removes ID3v1 on request [${backend}]`, async () => {
      const buf = await saveSteps(backend, [
        { title: "First Title" },
        { title: "Second Title", options: { id3v1: "remove" } },
      ]);
      expect(id3v1(buf)).toBeUndefined();
      expect(await readTitle(backend, buf)).toStrictEqual("Second Title");
    });

    it(`combines version and ID3v1 options [${backend}]`, async () => {
      const buf = await saveSteps(backend, [
        {
          title: "Combined Title",
          year: 2024,
          options: { id3v2Version: 3, id3v1: "remove" },
        },
      ]);
      expect(id3v2Version(buf)).toStrictEqual(3);
      expect(id3v1(buf)).toBeUndefined();
    });

    it(`honors saveToFile options [${backend}]`, async () => {
      const path = await tempMp3();
      try {
        const file = await taglibs[backend].open(path);
        try {
          file.tag().setTitle("File Title");
          await file.saveToFile(undefined, {
            id3v2Version: 3,
            id3v1: "remove",
          });
        } finally {
          file.dispose();
        }
        const buf = new Uint8Array(await readFile(path));
        expect(id3v2Version(buf)).toStrictEqual(3);
        expect(id3v1(buf)).toBeUndefined();
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }

  it("ignores ID3 options on non-MP3 formats", async () => {
    const buf = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    const file = await taglibs.wasi.open(buf);
    try {
      file.tag().setTitle("M4A Title");
      expect(file.save({ id3v2Version: 3, id3v1: "remove" })).toStrictEqual(
        true,
      );
      expect(file.tag().title).toStrictEqual("M4A Title");
    } finally {
      file.dispose();
    }
  });
});
