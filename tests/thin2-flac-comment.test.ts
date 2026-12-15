/**
 * FLAC scalar comment access must preserve TagLib's native TagUnion fallback
 * (ID3v2/ID3v1 when the Xiph comment has no comment field) and its write
 * propagation to every tag, while keeping the Xiph field choice deterministic.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const enc = new TextEncoder();
const dec = new TextDecoder("latin1");

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function synchsafe(value: number): Uint8Array {
  return new Uint8Array([
    (value >> 21) & 0x7f,
    (value >> 14) & 0x7f,
    (value >> 7) & 0x7f,
    value & 0x7f,
  ]);
}

function count(haystack: Uint8Array, needle: string): number {
  const text = dec.decode(haystack);
  let found = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    found++;
    index += needle.length;
  }
  return found;
}

/** FLAC fixture with a prepended ID3v2.4 COMM frame and no Xiph comment field. */
async function mixedFlacComment(): Promise<Uint8Array> {
  const body = cat(
    new Uint8Array([0x03]),
    enc.encode("eng"),
    new Uint8Array([0]),
    enc.encode("ID3 Comment"),
  );
  const frame = cat(
    enc.encode("COMM"),
    synchsafe(body.length),
    new Uint8Array(2),
    body,
  );
  const tag = cat(
    enc.encode("ID3"),
    new Uint8Array([4, 0, 0]),
    synchsafe(frame.length),
    frame,
  );
  const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
  return cat(tag, flac);
}

describe("FLAC scalar comment follows the native TagUnion", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] reads ID3v2 fallback, writes both tags, and clears both`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const seed = await mixedFlacComment();

      const reader = await taglib.open(seed.slice());
      try {
        expect(reader.tag().comment).toStrictEqual("ID3 Comment");
      } finally {
        reader.dispose();
      }

      const writer = await taglib.open(seed.slice());
      let updated: Uint8Array;
      try {
        writer.tag().setComment("Updated Comment");
        expect(writer.save()).toStrictEqual(true);
        updated = writer.getFileBuffer();
      } finally {
        writer.dispose();
      }
      expect(count(updated, "ID3 Comment")).toStrictEqual(0);
      expect(count(updated, "Updated Comment")).toBeGreaterThanOrEqual(2);

      const reopened = await taglib.open(updated.slice());
      try {
        expect(reopened.tag().comment).toStrictEqual("Updated Comment");
        expect(reopened.getProperty("COMMENT")).toStrictEqual([
          "Updated Comment",
        ]);
      } finally {
        reopened.dispose();
      }

      const remover = await taglib.open(updated.slice());
      let cleared: Uint8Array;
      try {
        remover.tag().setComment("");
        expect(remover.save()).toStrictEqual(true);
        cleared = remover.getFileBuffer();
      } finally {
        remover.dispose();
      }
      expect(count(cleared, "Updated Comment")).toStrictEqual(0);
      const after = await taglib.open(cleared);
      try {
        expect(after.tag().comment).toStrictEqual("");
      } finally {
        after.dispose();
      }

      const clearOriginal = await taglib.open(seed.slice());
      let clearedOriginal: Uint8Array;
      try {
        clearOriginal.tag().setComment("");
        expect(clearOriginal.save()).toStrictEqual(true);
        clearedOriginal = clearOriginal.getFileBuffer();
      } finally {
        clearOriginal.dispose();
      }
      expect(count(clearedOriginal, "ID3 Comment")).toStrictEqual(0);
      const originalAfter = await taglib.open(clearedOriginal);
      try {
        expect(originalAfter.tag().comment).toStrictEqual("");
      } finally {
        originalAfter.dispose();
      }
    });
  }
});
