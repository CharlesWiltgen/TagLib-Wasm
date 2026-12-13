/**
 * @fileoverview saveToFile / copyWithTags structure transfer.
 *
 * A save-as (the WASI path-mode save, or either backend's partial-load save)
 * loads the ORIGINAL file into a fresh handle and adopts the editing handle's
 * per-owner structure onto it. The adopted structure carries the values the
 * caller WROTE beside the baseline those bytes loaded, so the fresh handle's
 * diff applies only the caller's changes — never the merged read projection
 * (whose basic fields are scalar first values and whose alias spellings are
 * collapsed), which would rewrite every secondary tag and collapse
 * multi-value fields.
 *
 * Cases open by path and save-as, so the WASI half runs the transfer. On
 * Emscripten a path open is a full load and saveToFile(dest) writes that same
 * handle (no second handle), so its half is a BASELINE: it asserts
 * cross-backend agreement and cannot fail for a transfer defect.
 *
 * Physical assertions (tag payload bytes, ID3v1 fields) keep the scenarios
 * honest: a merged read projection reports "V2Artist" whichever tag actually
 * holds it, so only the bytes distinguish an untouched tag from a rewritten
 * one.
 */

import { beforeAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { createTempFile, patchFlacComments } from "./test-utils.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

let taglibs: Record<Backend, TagLib>;

beforeAll(async () => {
  taglibs = {
    wasi: await TagLib.initialize({ forceWasmType: "wasi" }),
    emscripten: await TagLib.initialize({ forceWasmType: "emscripten" }),
  };
});

// --- byte/fixture helpers ---------------------------------------------------

function cat(...parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((total, part) => total + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function hasBytes(haystack: Uint8Array, needle: string): boolean {
  const bytes = enc.encode(needle);
  outer: for (let i = 0; i + bytes.length <= haystack.length; i++) {
    for (let j = 0; j < bytes.length; j++) {
      if (haystack[i + j] !== bytes[j]) continue outer;
    }
    return true;
  }
  return false;
}

function synchsafe(value: number): Uint8Array {
  return new Uint8Array([
    (value >> 21) & 0x7f,
    (value >> 14) & 0x7f,
    (value >> 7) & 0x7f,
    value & 0x7f,
  ]);
}

function frame(id: string, body: Uint8Array): Uint8Array {
  return cat(enc.encode(id), synchsafe(body.length), new Uint8Array(2), body);
}

/** ID3v2.4 UTF-8 text frame; NUL-separated strings read as multiple values. */
function textFrame(id: string, ...values: string[]): Uint8Array {
  return frame(id, cat(new Uint8Array([3]), enc.encode(values.join("\0"))));
}

function id3v2Tag(frames: Uint8Array[]): Uint8Array {
  const body = frames.reduce((total, part) => total + part.length, 0);
  return cat(
    enc.encode("ID3"),
    new Uint8Array([4, 0, 0]),
    synchsafe(body),
    ...frames,
  );
}

/** APEv2 item: 4-byte value size, 4-byte flags, key NUL, value. */
function apeItem(key: string, value: string, flags = 0): Uint8Array {
  const text = enc.encode(value);
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, text.length, true);
  new DataView(head.buffer).setUint32(4, flags, true);
  return cat(head, enc.encode(key), new Uint8Array([0]), text);
}

/** One APE text item carrying NUL-separated values (the multi-value shape). */
function apeMulti(key: string, values: string[]): Uint8Array {
  return apeItem(key, values.join("\0"));
}

/** Footer-only APEv2 tag (no header), as most writers append it. */
function apev2Tag(items: Uint8Array[]): Uint8Array {
  const body = items.reduce((total, item) => total + item.length, 0);
  const footer = new Uint8Array(32);
  footer.set(enc.encode("APETAGEX"), 0);
  const view = new DataView(footer.buffer);
  view.setUint32(8, 2000, true); // version
  view.setUint32(12, body + 32, true); // tag size, footer included
  view.setUint32(16, items.length, true); // item count
  return cat(...items, footer);
}

function id3v1Tag(fields: {
  title?: string;
  artist?: string;
  album?: string;
  comment?: string;
  genre?: number;
}): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(enc.encode("TAG"), 0);
  const put = (offset: number, width: number, value: string | undefined) => {
    if (value === undefined) return;
    tag.set(enc.encode(value).subarray(0, width), offset);
  };
  put(3, 30, fields.title);
  put(33, 30, fields.artist);
  put(63, 30, fields.album);
  put(97, 28, fields.comment);
  tag[127] = fields.genre ?? 255;
  return tag;
}

let plainMp3: Uint8Array | undefined;

/** The fixture's audio frames plus exactly the requested tag blocks. */
async function mp3With(seed: {
  id3v2?: Uint8Array[];
  ape?: Uint8Array[];
  id3v1?: Parameters<typeof id3v1Tag>[0];
}): Promise<Uint8Array> {
  plainMp3 ??= new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const plain = plainMp3;
  const tagSize =
    (plain[6] << 21) | (plain[7] << 14) | (plain[8] << 7) | plain[9];
  let audio = plain.subarray(10 + tagSize);
  if (
    dec.decode(audio.subarray(audio.length - 128, audio.length - 125)) === "TAG"
  ) {
    audio = audio.subarray(0, audio.length - 128);
  }
  return cat(
    seed.id3v2 === undefined ? new Uint8Array(0) : id3v2Tag(seed.id3v2),
    audio,
    seed.ape === undefined ? new Uint8Array(0) : apev2Tag(seed.ape),
    seed.id3v1 === undefined ? new Uint8Array(0) : id3v1Tag(seed.id3v1),
  );
}

/** All seven basic fields, deliberately different per physical tag. */
function fullSeed() {
  return {
    id3v2: [
      textFrame("TIT2", "V2Title"),
      textFrame("TPE1", "V2Artist"),
      textFrame("TALB", "V2Album"),
      textFrame("TCON", "Rock"),
      textFrame("TDRC", "2020"),
      textFrame("TRCK", "3"),
      frame("COMM", cat(new Uint8Array([3]), enc.encode("eng\0V2Comment"))),
    ],
    ape: [
      apeItem("TITLE", "ApeTitle"),
      apeItem("ARTIST", "ApeArtist"),
      apeItem("COMMENT", "ApeHiddenComment"),
    ],
    id3v1: {
      title: "V1Title",
      artist: "V1Artist",
      album: "V1Album",
      comment: "V1Comment",
      genre: 17,
    },
  };
}

function id3v1AtEnd(bytes: Uint8Array): Record<string, string | number> {
  const tag = bytes.subarray(bytes.length - 128);
  const field = (offset: number, width: number): string => {
    const slice = tag.subarray(offset, offset + width);
    const nul = slice.indexOf(0);
    return dec.decode(nul === -1 ? slice : slice.subarray(0, nul));
  };
  return {
    title: field(3, 30),
    artist: field(33, 30),
    album: field(63, 30),
    comment: field(97, 28),
    genre: tag[127] ?? 255,
  };
}

/** FLAC fixture with a hand-rendered ID3v2 (front) and ID3v1 (back) tag. */
async function flacWithId3(): Promise<Uint8Array> {
  const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
  const v2 = id3v2Tag([textFrame("TIT2", "id3v2-title")]);
  const v1 = id3v1Tag({ title: "id3v1-title", artist: "id3v1-artist" });
  return cat(v2, flac, v1);
}

/** Read a temp path and remove it. */
async function readAndRemove(path: string): Promise<Uint8Array> {
  const bytes = new Uint8Array(await readFile(path));
  await rm(path).catch(() => {});
  return bytes;
}

// --- tests ------------------------------------------------------------------

describe("saveToFile transfers the editing structure", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a title-only copyWithTags keeps the other physical tags`, async () => {
      const src = await createTempFile(".mp3");
      const dst = await createTempFile(".mp3");
      await writeFile(src, await mp3With(fullSeed()));
      try {
        await taglibs[backend].copyWithTags(src, dst, { title: "NewTitle" });
        const saved = await readAndRemove(dst);

        // The ID3v2 frames the caller did not edit are untouched.
        expect(hasBytes(saved, "V2Artist")).toBe(true);
        expect(hasBytes(saved, "V2Album")).toBe(true);
        expect(hasBytes(saved, "V2Comment")).toBe(true);
        // The secondary APE tag is not rewritten from the merged projection.
        expect(hasBytes(saved, "ApeArtist")).toBe(true);
        expect(hasBytes(saved, "ApeHiddenComment")).toBe(true);
        // ID3v1 keeps its distinct fields; only the written title changes.
        expect(id3v1AtEnd(saved)).toStrictEqual({
          title: "NewTitle",
          artist: "V1Artist",
          album: "V1Album",
          comment: "V1Comment",
          genre: 17,
        });

        const reopened = await taglibs[backend].open(saved);
        try {
          expect(reopened.tag().title).toStrictEqual("NewTitle");
          expect(reopened.properties().artist).toStrictEqual(["V2Artist"]);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(src).catch(() => {});
        await rm(dst).catch(() => {});
      }
    });

    // Baseline at the base commit: the old merge already turned an absent
    // read key into a clear. Kept as the regression guard for the adopted
    // diff, which must keep applying null as an explicit clear.
    it(`[${backend}] an explicit clear replays as a clear`, async () => {
      const src = await createTempFile(".mp3");
      const dst = await createTempFile(".mp3");
      await writeFile(src, await mp3With(fullSeed()));
      try {
        const file = await taglibs[backend].open(src);
        try {
          // A typed clear is a TagUnion write; the replay must restore its
          // broadcast scope through setTagData on the fresh handle.
          file.tag().setArtist("");
          await file.saveToFile(dst);
        } finally {
          file.dispose();
        }
        const saved = await readAndRemove(dst);
        expect(hasBytes(saved, "V2Artist")).toBe(false);
        expect(hasBytes(saved, "ApeArtist")).toBe(false);
        expect(hasBytes(saved, "V1Artist")).toBe(false);

        const reopened = await taglibs[backend].open(saved);
        try {
          expect(reopened.properties().artist).toBeUndefined();
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(src).catch(() => {});
        await rm(dst).catch(() => {});
      }
    });

    it(`[${backend}] an equal-value write still applies`, async () => {
      // A write that equals the read is still a write: it replaces the field
      // on every spelling. The overlaid read only shows the canonical one, so
      // a diff against it would skip the write and keep the alias spelling.
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["ALBUM ARTIST", "Alias Value"],
          ["ALBUMARTIST", "Canonical Value"],
        ],
        [],
      );
      const src = await createTempFile(".flac");
      const dst = await createTempFile(".flac");
      await writeFile(src, seeded);
      try {
        const file = await taglibs[backend].open(src);
        try {
          expect(
            file.properties().albumArtist,
            "precondition: the canonical spelling is what the read shows",
          ).toStrictEqual(["Canonical Value"]);
          file.setProperty("albumArtist", "Canonical Value");
          await file.saveToFile(dst);
        } finally {
          file.dispose();
        }
        const saved = await readAndRemove(dst);
        expect(hasBytes(saved, "ALBUM ARTIST=Alias Value")).toBe(false);
        expect(hasBytes(saved, "ALBUMARTIST=Canonical Value")).toBe(true);
      } finally {
        await rm(src).catch(() => {});
        await rm(dst).catch(() => {});
      }
    });

    it(`[${backend}] a partial-load reconstruct applies an equal-value write`, async () => {
      // The same replay through the other reconstruct entry point
      // (saveViaFreshHandle with a partial source), so the Emscripten half is
      // a real reconstruct, not the in-place baseline above.
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["ALBUM ARTIST", "Alias Value"],
          ["ALBUMARTIST", "Canonical Value"],
        ],
        [],
      );
      const dst = await createTempFile(".flac");
      try {
        const file = await taglibs[backend].open(
          new File([seeded.slice()], "seed.flac"),
          { partial: true, maxHeaderSize: 8192, maxFooterSize: 1024 },
        );
        try {
          expect(
            () => file.getFileBuffer(),
            "precondition: the seed must be a partial load",
          ).toThrow();
          file.setProperty("albumArtist", "Canonical Value");
          await file.saveToFile(dst);
        } finally {
          file.dispose();
        }
        const saved = await readAndRemove(dst);
        expect(hasBytes(saved, "ALBUM ARTIST=Alias Value")).toBe(false);
        expect(hasBytes(saved, "ALBUMARTIST=Canonical Value")).toBe(true);
      } finally {
        await rm(dst).catch(() => {});
      }
    });

    it(`[${backend}] _stripId3 transfers to the rebuilt file`, async () => {
      const src = await createTempFile(".flac");
      const dst = await createTempFile(".flac");
      await writeFile(src, await flacWithId3());
      try {
        const file = await taglibs[backend].open(src);
        try {
          file.stripId3Tags({ v1: true, v2: false });
          await file.saveToFile(dst);
        } finally {
          file.dispose();
        }
        const saved = await readAndRemove(dst);
        const reopened = await taglibs[backend].open(saved);
        try {
          expect(reopened.hasId3Tags()).toStrictEqual({
            v1: false,
            v2: true,
          });
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(src).catch(() => {});
        await rm(dst).catch(() => {});
      }
    });

    it(`[${backend}] a partial-load reconstruct transfers _stripId3`, async () => {
      // The strip is a write directive, not a read: the partial handle applies
      // and records it, and the full-file rebuild must replay it.
      const seeded = await flacWithId3();
      const dst = await createTempFile(".flac");
      try {
        const file = await taglibs[backend].open(
          new File([seeded.slice()], "seed.flac"),
          { partial: true, maxHeaderSize: 8192, maxFooterSize: 1024 },
        );
        try {
          expect(
            () => file.getFileBuffer(),
            "precondition: the seed must be a partial load",
          ).toThrow();
          expect(
            file.hasId3Tags(),
            "precondition: both ID3 tags sit in the windows",
          ).toStrictEqual({ v1: true, v2: true });
          file.stripId3Tags({ v1: true, v2: false });
          await file.saveToFile(dst);
        } finally {
          file.dispose();
        }
        const saved = await readAndRemove(dst);
        const reopened = await taglibs[backend].open(saved);
        try {
          expect(reopened.hasId3Tags()).toStrictEqual({
            v1: false,
            v2: true,
          });
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dst).catch(() => {});
      }
    });

    it(`[${backend}] a second reconstruction from one handle fabricates no writes`, async () => {
      // The read projection collapses a multi-value APE artist to its first
      // value only if it is (wrongly) replayed; a written-value replay leaves
      // the untouched item alone on every rebuild.
      const src = await createTempFile(".mp3");
      const first = await createTempFile(".mp3");
      const second = await createTempFile(".mp3");
      await writeFile(
        src,
        await mp3With({
          id3v2: [textFrame("TIT2", "V2Title"), textFrame("TPE1", "V2Artist")],
          ape: [apeMulti("ARTIST", ["Bob", "Bea"])],
          id3v1: { title: "V1Title", artist: "V1Artist" },
        }),
      );
      try {
        const file = await taglibs[backend].open(src);
        try {
          file.tag().setTitle("NewTitle");
          await file.saveToFile(first);
          await file.saveToFile(second);
        } finally {
          file.dispose();
        }
        const firstBytes = await readAndRemove(first);
        const secondBytes = await readAndRemove(second);
        expect(hasBytes(firstBytes, "Bob\0Bea")).toBe(true);
        expect(hasBytes(secondBytes, "Bob\0Bea")).toBe(true);
        expect(secondBytes).toStrictEqual(firstBytes);

        const reopened = await taglibs[backend].open(secondBytes);
        try {
          expect(reopened.tag().title).toStrictEqual("NewTitle");
          expect(reopened.properties().artist).toStrictEqual(["V2Artist"]);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(src).catch(() => {});
        await rm(first).catch(() => {});
        await rm(second).catch(() => {});
      }
    });
  }
});
