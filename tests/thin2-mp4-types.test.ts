/**
 * Unmapped MP4 integer atoms must be constructed with the native item type
 * TagLib's handler expects (UInt for sfID, LongLong for plID) and read back
 * through the same typed channels, with range validation.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { MetadataError } from "../src/errors.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

describe("unmapped MP4 integer atoms", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] UInt and 64-bit LongLong values round-trip exactly`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let saved: Uint8Array;
      try {
        file.setMP4Item("sfID", "4000000000");
        file.setMP4Item("plID", "9223372036854775807");
        expect(file.getMP4Item("sfID")).toStrictEqual("4000000000");
        expect(file.getMP4Item("plID")).toStrictEqual("9223372036854775807");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        expect(reopened.getMP4Item("sfID")).toStrictEqual("4000000000");
        expect(reopened.getMP4Item("plID")).toStrictEqual(
          "9223372036854775807",
        );
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] Int atoms enforce their signed-short serialized range`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let saved: Uint8Array;
      try {
        file.setMP4Item("hdvd", "32767");
        expect(file.getMP4Item("hdvd")).toStrictEqual("32767");
        expectThrows(
          () => file.setMP4Item("hdvd", "32768"),
          "INVALID_ARGUMENT",
        );
        expect(file.getMP4Item("hdvd")).toStrictEqual("32767");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      let lowered: Uint8Array;
      try {
        expect(reopened.getMP4Item("hdvd")).toStrictEqual("32767");
        reopened.setMP4Item("hdvd", "-32768");
        expect(reopened.getMP4Item("hdvd")).toStrictEqual("-32768");
        expectThrows(
          () => reopened.setMP4Item("hdvd", "-32769"),
          "INVALID_ARGUMENT",
        );
        expect(reopened.getMP4Item("hdvd")).toStrictEqual("-32768");
        expect(reopened.save()).toStrictEqual(true);
        lowered = reopened.getFileBuffer();
      } finally {
        reopened.dispose();
      }
      const final = await taglib.open(lowered);
      try {
        expect(final.getMP4Item("hdvd")).toStrictEqual("-32768");
      } finally {
        final.dispose();
      }
    });

    it(`[${backend}] mapped UInt atoms keep their full uint32 value`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let saved: Uint8Array;
      try {
        file.setMP4Item("tvsn", "4000000000");
        file.setMP4Item("tves", "4294967295");
        expect(file.getMP4Item("tvsn")).toStrictEqual("4000000000");
        expect(file.getMP4Item("tves")).toStrictEqual("4294967295");
        expectThrows(
          () => file.setMP4Item("tvsn", "4294967296"),
          "INVALID_ARGUMENT",
        );
        expectThrows(() => file.setMP4Item("tves", "-1"), "INVALID_ARGUMENT");
        expect(file.getMP4Item("tvsn")).toStrictEqual("4000000000");
        expect(file.getMP4Item("tves")).toStrictEqual("4294967295");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        expect(reopened.getMP4Item("tvsn")).toStrictEqual("4000000000");
        expect(reopened.getMP4Item("tves")).toStrictEqual("4294967295");
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] out-of-range numeric atom values are rejected without changing the atom`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        file.setMP4Item("sfID", "4000000000");
        expectThrows(
          () => file.setMP4Item("sfID", "4294967296"),
          "INVALID_ARGUMENT",
        );
        expectThrows(
          () => file.setMP4Item("plID", "9223372036854775808"),
          "INVALID_ARGUMENT",
        );
        expectThrows(() => file.setMP4Item("stik", "256"), "INVALID_ARGUMENT");
        expect(file.getMP4Item("sfID")).toStrictEqual("4000000000");
        expect(file.getMP4Item("plID")).toBeUndefined();
      } finally {
        file.dispose();
      }
    });
  }
});
