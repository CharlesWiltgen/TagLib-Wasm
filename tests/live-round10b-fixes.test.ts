/**
 * Round-10B partial-loading regressions:
 *
 *  1. An edit the physical owner ignores during an in-flight partial save is
 *     not journaled and not replayed into the settled generation.
 *  2. A footer window too small to probe for APEv2 ahead of ID3v1 (128..159
 *     bytes) falls back to a full load, on open and after settlement.
 *  3. WindowStream serves a read that spans head, gap and tail as one logical
 *     range, so TagLib's backward Ogg page search reaches the final page.
 *  4. MP4 partial eligibility requires the top-level media atom headers to be
 *     observable through the windows, so properties see every mdat length.
 */

import { afterAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TagLib } from "../src/taglib.ts";
import { FileOperationError } from "../src/errors.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { cleanupTempFiles, createTempFile } from "./test-utils.ts";

const FIXTURES = join(process.cwd(), "tests/test-files");
const MP3 = join(FIXTURES, "mp3/kiss-snippet.mp3");
const XING_MP3 = join(FIXTURES, "mp3/bitrate-mode/vbr-lame.mp3");
const OGG = join(FIXTURES, "ogg/kiss-snippet.ogg");
const ALAC = join(FIXTURES, "mp4/alac.m4a");

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

afterAll(cleanupTempFiles);

async function bytesAt(path: string): Promise<Uint8Array<ArrayBuffer>> {
  return Uint8Array.from(await readFile(path));
}

function cat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const enc = new TextEncoder();

function apeText(key: string, value: string): Uint8Array {
  const encoded = enc.encode(value);
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, encoded.length, true);
  return cat(head, enc.encode(key), new Uint8Array([0]), encoded);
}

function apev2Tag(items: Uint8Array[]): Uint8Array {
  const body = cat(...items);
  const footer = new Uint8Array(32);
  footer.set(enc.encode("APETAGEX"), 0);
  const view = new DataView(footer.buffer);
  view.setUint32(8, 2000, true);
  view.setUint32(12, body.length + 32, true);
  view.setUint32(16, items.length, true);
  return cat(body, footer);
}

function id3v1Tag(): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(enc.encode("TAG"), 0);
  tag.set(enc.encode("V1 Title"), 3);
  tag.set(enc.encode("V1 Artist"), 33);
  tag[127] = 17;
  return tag;
}

/** Find the offset of a byte pattern; -1 when absent. */
function findBytes(bytes: Uint8Array, pattern: readonly number[]): number {
  outer: for (let i = 0; i + pattern.length <= bytes.length; i++) {
    for (let j = 0; j < pattern.length; j++) {
      if (bytes[i + j] !== pattern[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/** One synthetic 100-byte final Ogg page after the fixture's penultimate page. */
function smallFinalPageOgg(source: Uint8Array): Uint8Array<ArrayBuffer> {
  let offset = 0;
  let lastPage = 0;
  while (offset + 27 <= source.length) {
    if (
      findBytes(
        source.subarray(offset, offset + 4),
        [0x4f, 0x67, 0x67, 0x53],
      ) !== 0
    ) {
      break;
    }
    const segments = source[offset + 26];
    let payload = 0;
    for (let i = 0; i < segments; i++) payload += source[offset + 27 + i];
    lastPage = offset;
    offset += 27 + segments + payload;
  }
  const page = new Uint8Array(100);
  page.set(enc.encode("OggS"), 0);
  page[4] = 0;
  page[5] = 4; // last page of the stream
  // Keep the original last page's granule position, serial and sequence.
  page.set(source.subarray(lastPage + 6, lastPage + 22), 6);
  page[26] = 1;
  page[27] = 72; // 27 header + 1 lacing + 72 payload = 100
  return cat(source.slice(0, lastPage), page);
}

function topLevelAtomEnd(bytes: Uint8Array, type: string): number | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    let size = view.getUint32(offset);
    const atomType = String.fromCodePoint(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    if (size === 1) {
      if (offset + 16 > bytes.length) return undefined;
      size = Number(view.getBigUint64(offset + 8));
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    if (size < 8) return undefined;
    if (atomType === type) return offset + size;
    offset += size;
  }
  return undefined;
}

describe("partial edit journal records accepted edits only", () => {
  for (const backend of BACKENDS) {
    // Slice 0c retired raw-frame ownership: a later write to the same ID
    // wins, so a ratings clear made during an in-flight save applies after
    // settlement and reaches the next save.
    it(`[${backend}] a ratings clear during a save applies after settlement and is saved next`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const bytes = await bytesAt(MP3);
      const dst = await createTempFile(".mp3");
      const dst2 = await createTempFile(".mp3");
      const file = await tl.open(new File([bytes], "src.mp3"), {
        partial: true,
        maxHeaderSize: 4096,
        maxFooterSize: 1024,
      });
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        const popm = cat(
          enc.encode("a@b.c"),
          new Uint8Array([0, 0x80, 0, 0, 0, 7]),
        );
        file.setId3v2Frames("POPM", [popm]);
        const pending = file.saveToFile(dst);
        file.setRatings([]);
        await pending;
        expect(
          file.getId3v2Frames("POPM").length,
          `${backend}: the clear was lost at settlement`,
        ).toStrictEqual(0);
        await file.saveToFile(dst2);
      } finally {
        file.dispose();
      }
      try {
        const reopened = await tl.open(await bytesAt(dst2), {
          partial: false,
        });
        try {
          expect(
            reopened.getId3v2Frames("POPM").length,
            `${backend}: the next save lost the clear`,
          ).toStrictEqual(0);
          expect(reopened.getRatings().length).toStrictEqual(0);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dst).catch(() => {});
        await rm(dst2).catch(() => {});
      }
    });
  }
});

describe("small footer with ID3v1 and APEv2", () => {
  async function xingWithApeAndId3v1(): Promise<Uint8Array<ArrayBuffer>> {
    return cat(
      await bytesAt(XING_MP3),
      apev2Tag([apeText("ARTIST", "ApeArtist"), apeText("TITLE", "ApeTitle")]),
      id3v1Tag(),
    );
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] maxFooterSize 128 before ID3v1 falls back to a full load`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await xingWithApeAndId3v1();
      const full = await tl.open(seed, { partial: false });
      const expectedArtist = full.getProperty("ARTIST");
      full.dispose();
      expect(expectedArtist).toStrictEqual(["ApeArtist"]);

      const file = await tl.open(new File([seed], "ape-id3v1.mp3"), {
        partial: true,
        maxHeaderSize: 2048,
        maxFooterSize: 128,
      });
      try {
        expect(
          file.getFileBuffer().length,
          `${backend}: the window cannot rule out an APE footer before ID3v1`,
        ).toStrictEqual(seed.length);
        expect(file.getProperty("ARTIST")).toStrictEqual(expectedArtist);
      } finally {
        file.dispose();
      }
    });
  }

  it("[emscripten] after in-place settlement with a trailing ID3v1", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    await writeFile(path, await bytesAt(XING_MP3));
    const file = await tl.open(path, {
      partial: true,
      maxHeaderSize: 2048,
      maxFooterSize: 128,
    });
    try {
      expectThrows(
        () => file.getFileBuffer(),
        FileOperationError,
        "partially loaded",
      );
      file.tag().setTitle("Settled Title");
      await file.saveToFile(undefined, { id3v1: "write" });
      expect(
        file.getFileBuffer().length,
        "a rendered trailing ID3v1 needs the APE probe range: settle full",
      ).toBeGreaterThan(0);
    } finally {
      file.dispose();
    }
  });
});

describe("WindowStream logical range reads", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a small final Ogg page beyond a short gap keeps real properties`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const bytes = smallFinalPageOgg(await bytesAt(OGG));
      const full = await tl.open(bytes, { partial: false });
      const expected = full.audioProperties();
      full.dispose();
      const headerSize = bytes.length - 700; // gap 188 with a 512-byte footer
      const file = await tl.open(new File([bytes], "small-final-page.ogg"), {
        partial: true,
        maxHeaderSize: headerSize,
        maxFooterSize: 512,
      });
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        expect(
          file.audioProperties(),
          `${backend}: the backward Ogg page search must see the tail page`,
        ).toStrictEqual(expected);
      } finally {
        file.dispose();
      }
    });
  }
});

describe("MP4 partial eligibility needs observable media atoms", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a header ending after moov with no mdat header falls back`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const bytes = await bytesAt(ALAC);
      const stsd = findBytes(bytes, [0x73, 0x74, 0x73, 0x64]);
      expect(stsd, "fixture has an stsd box").toBeGreaterThan(4);
      // Clear the nominal ALAC bitrate so properties must derive it from mdat.
      new DataView(bytes.buffer).setUint32(stsd - 4 + 80, 0);
      const moovEnd = topLevelAtomEnd(bytes, "moov");
      expect(moovEnd).toBeGreaterThan(0);

      const full = await tl.open(bytes, { partial: false });
      const expected = full.audioProperties();
      full.dispose();
      const file = await tl.open(new File([bytes], "no-mdat-header.m4a"), {
        partial: true,
        maxHeaderSize: moovEnd!,
        maxFooterSize: 1024,
      });
      try {
        expect(
          file.audioProperties(),
          `${backend}: partial MP4 must not drop mdat from the bitrate`,
        ).toStrictEqual(expected);
        expect(
          file.getFileBuffer().length,
          `${backend}: the mdat header is unobservable, so load in full`,
        ).toStrictEqual(bytes.length);
      } finally {
        file.dispose();
      }
    });
  }
});
