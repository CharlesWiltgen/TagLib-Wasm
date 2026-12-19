/**
 * Thin-4 cleanup: lossless native PropertyMap transport, alias precedence with
 * empty canonical lists, explicit totals on typed writes, and prototype-safe
 * property translation/patch construction.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib.ts";
import { mergeTagUpdates } from "../src/utils/tag-mapping.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

function expectCanonicalEmptyBarcode(file: AudioFile): void {
  const props = file.properties() as Record<string, string[]>;
  expect(props.barcode, "the canonical empty value must win").toStrictEqual([
    "",
  ]);
  expect(file.getProperty("barcode")).toBeUndefined();
}

describe("native PropertyMap transport", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] canonical empty atom beats a non-empty alias before and after reopen`, async () => {
      // Emscripten is the baseline (it already exposed the empty canonical
      // list); WASI dropped it at projection and let the alias win.
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
      const file = await tl.open(source);
      let saved: Uint8Array;
      try {
        file.setMP4FreeformItems([
          {
            mean: "com.apple.iTunes",
            name: "BARCODE",
            type: "jpeg",
            value: new Uint8Array([1, 2, 3]),
          },
          {
            mean: "com.apple.iTunes",
            name: "UPC",
            type: "utf8",
            value: "123",
          },
        ]);
        expectCanonicalEmptyBarcode(file);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const reopened = await tl.open(saved);
      try {
        expectCanonicalEmptyBarcode(reopened);
      } finally {
        reopened.dispose();
      }
    });
  }
});

describe("typed write totals", () => {
  for (const backend of BACKENDS) {
    // A pair and a different total in one edit: the one that differs from
    // the file wins, the total when both do (owner, 2026-12-16). Both differ
    // from this clean file, so the total wins and no contradiction is stored;
    // the pair then carries it, so no separate TRACKTOTAL is left, as for any
    // stated pair ("a new raw pair does not leave a contradicting stale
    // total"). readTags() still reports totalTracks 15.
    it(`[${backend}] an explicit totalTracks beside a different combined trackNumber wins on FLAC`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const clean = await tl.open(new Uint8Array(source));
      let seeded: Uint8Array;
      try {
        clean.setProperties({ trackNumber: [], totalTracks: [] });
        expect(clean.save()).toStrictEqual(true);
        seeded = clean.getFileBuffer();
      } finally {
        clean.dispose();
      }

      const file = await tl.open(seeded);
      let saved: Uint8Array;
      try {
        mergeTagUpdates(file, { trackNumber: "3/12", totalTracks: 15 });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const reopened = await tl.open(saved);
      try {
        const props = reopened.properties() as Record<string, string[]>;
        expect(props.trackNumber).toStrictEqual(["3/15"]);
        expect(props.totalTracks).toStrictEqual(undefined);
      } finally {
        reopened.dispose();
      }
    });
  }
});

describe("prototype-safe property translation", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] constructor and __proto__ are ordinary properties`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      let saved: Uint8Array;
      try {
        file.setProperty("constructor", "ctor-value");
        file.setProperty("__proto__", "proto-value");
        expect(file.getProperty("constructor")).toStrictEqual(["ctor-value"]);
        expect(file.getProperty("__proto__")).toStrictEqual(["proto-value"]);
        const props = file.properties() as Record<string, string[]>;
        expect(Object.getPrototypeOf(props)).toStrictEqual(Object.prototype);
        expect(Object.hasOwn(props, "CONSTRUCTOR")).toStrictEqual(true);
        expect(props.CONSTRUCTOR).toStrictEqual(["ctor-value"]);
        expect(Object.hasOwn(props, "__PROTO__")).toStrictEqual(true);
        expect(props.__PROTO__).toStrictEqual(["proto-value"]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const reopened = await tl.open(saved);
      try {
        expect(reopened.getProperty("constructor")).toStrictEqual([
          "ctor-value",
        ]);
        expect(reopened.getProperty("__proto__")).toStrictEqual([
          "proto-value",
        ]);
      } finally {
        reopened.dispose();
      }
    });
  }
});
