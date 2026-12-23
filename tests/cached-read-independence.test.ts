/**
 * Public reads must not hand callers shared mutable state from the WASI read
 * projection cache: mutating a returned array or byte buffer must never leak
 * into the next read or write.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { TEST_PICTURES } from "./test-utils.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

describe("public reads are isolated from cached projection state", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] mutating a properties() array does not affect later reads or writes`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      let saved: Uint8Array;
      try {
        file.setProperties({ artist: ["A", "B"] });
        const props = file.properties();
        props.artist?.push("MUTATED");
        expect(file.getProperty("artist")).toStrictEqual(["A", "B"]);
        file.setProperties({ title: ["Edited"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(reopened.getProperty("artist")).toStrictEqual(["A", "B"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] mutating picture bytes does not affect the next getPictures()`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      try {
        file.setPictures([TEST_PICTURES.frontCover]);
        const original = Uint8Array.from(TEST_PICTURES.frontCover.data);
        const first = file.getPictures();
        expect(first).toHaveLength(1);
        first[0].data?.fill(0);
        const second = file.getPictures();
        expect(second).toHaveLength(1);
        expect(second[0].data).toStrictEqual(original);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] mutating bext bytes does not affect the next getBextData()`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile("tests/test-files/flac/bext-ixml.flac")),
      );
      try {
        const original = file.getBextData();
        expect(original).toBeDefined();
        const snapshot = Uint8Array.from(original!);
        original![0] ^= 0xff;
        expect(file.getBextData()).toStrictEqual(snapshot);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a leading-underscore native property survives unrelated setProperties`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      let saved: Uint8Array;
      try {
        file.setProperties({ _CUSTOM: ["keep"] });
        file.setProperties({ title: ["Edited"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(reopened.getProperty("_CUSTOM")).toStrictEqual(["keep"]);
      } finally {
        reopened.dispose();
      }
    });
  }
});
