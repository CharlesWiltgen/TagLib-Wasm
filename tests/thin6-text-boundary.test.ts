/**
 * Thin-6 text boundary: empty property keys and ill-formed UTF-16 strings are
 * rejected at the shared public boundary before either binding mutates.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { MetadataError } from "../src/errors.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const APPLE_MEAN = "com.apple.iTunes";

async function seedBinaryBarcode(tl: TagLib): Promise<Uint8Array> {
  const seeded = await tl.open(
    new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
  );
  try {
    seeded.setMP4FreeformItems([
      {
        mean: APPLE_MEAN,
        name: "BARCODE",
        type: "jpeg",
        value: new Uint8Array([1, 2, 3, 4]),
      },
    ]);
    expect(seeded.save()).toStrictEqual(true);
    return seeded.getFileBuffer();
  } finally {
    seeded.dispose();
  }
}

function hasBinaryBarcode(file: {
  getMP4FreeformItems(): Array<{
    name: string;
    type: string;
    value: unknown;
  }>;
}): boolean {
  return file
    .getMP4FreeformItems()
    .some(
      (item) =>
        item.name === "BARCODE" &&
        item.type === "jpeg" &&
        item.value instanceof Uint8Array &&
        item.value.length === 4 &&
        item.value[0] === 1 &&
        item.value[1] === 2 &&
        item.value[2] === 3 &&
        item.value[3] === 4,
    );
}

function expectMetadataError(operation: () => void): void {
  expect(operation).toThrow(MetadataError);
}

describe("empty property keys", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects empty keys before either binding mutates`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await seedBinaryBarcode(tl);
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        const before = file.properties();
        expectMetadataError(() => file.setProperty("", "x"));
        // A rejected batch must leave every earlier edit and the mapped atom
        // untouched on both backends.
        expectMetadataError(() =>
          file.setProperties({ title: ["Changed"], "": ["x"] }),
        );
        expect(file.properties()).toStrictEqual(before);
        expect(hasBinaryBarcode(file)).toStrictEqual(true);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(hasBinaryBarcode(reopened)).toStrictEqual(true);
        expect(reopened.properties().title).not.toStrictEqual(["Changed"]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

describe("ill-formed UTF-16 strings", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects unpaired surrogates in scalar and property writes`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      try {
        const before = file.properties();
        const titleBefore = file.tag().title;

        expectMetadataError(() => file.tag().setTitle("A\uD800"));
        expect(file.tag().title).toStrictEqual(titleBefore);

        expectMetadataError(() => file.setProperty("title", "B\uDC00"));
        expectMetadataError(() => file.tag().setDate("2020\uD800"));
        expectMetadataError(() =>
          file.setProperties({ title: ["OK"], artist: ["A\uD800"] }),
        );
        expect(file.properties()).toStrictEqual(before);
        expect(file.tag().title).toStrictEqual(titleBefore);
      } finally {
        file.dispose();
      }
    });
  }
});
