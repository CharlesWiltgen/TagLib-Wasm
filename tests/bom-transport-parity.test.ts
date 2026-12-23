/**
 * BOM-preserving binding transports: a leading U+FEFF must survive reads on
 * both backends, including values longer than the Emscripten glue's 16-byte
 * manual-decode threshold and the MessagePack decoder's 200-byte threshold.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const BOM = "\uFEFF";
const APPLE = "com.apple.iTunes";

/** BOM (3 UTF-8 bytes) + repeat ASCII bytes: 17 bytes and 201 bytes. */
const LENGTHS = [
  { label: "above 16 bytes", repeat: 14 },
  { label: "above 200 bytes", repeat: 198 },
] as const;

function bomText(prefix: string, repeat: number): string {
  return `${BOM}${prefix.repeat(repeat)}`;
}

describe("BOM transport: ordinary property values", () => {
  for (const backend of BACKENDS) {
    for (const { label, repeat } of LENGTHS) {
      it(`[${backend}] FLAC title preserves a leading BOM ${label}`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const value = bomText("v", repeat);
        const file = await tl.open(
          new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        );
        let saved: Uint8Array;
        try {
          file.setProperty("title", value);
          expect(file.getProperty("title")).toStrictEqual([value]);
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }

        const reopened = await tl.open(saved);
        try {
          expect(reopened.getProperty("title")).toStrictEqual([value]);
          expect(reopened.properties().title).toStrictEqual([value]);
          expect(reopened.tag().title).toStrictEqual(value);
        } finally {
          reopened.dispose();
        }
      });
    }
  }
});

describe("BOM transport: MP4 freeform names and values", () => {
  for (const backend of BACKENDS) {
    for (const { label, repeat } of LENGTHS) {
      it(`[${backend}] freeform name and value preserve leading BOMs ${label}`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const name = bomText("n", repeat);
        const value = bomText("v", repeat);
        const file = await tl.open(
          new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
        );
        let saved: Uint8Array;
        try {
          file.setMP4FreeformItems([
            { mean: APPLE, name, type: "utf8", value },
          ]);
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }

        const reopened = await tl.open(saved);
        try {
          const item = reopened
            .getMP4FreeformItems()
            .find((entry) => entry.name === name);
          expect(item?.type).toStrictEqual("utf8");
          expect(item?.value).toStrictEqual(value);
          expect(reopened.getMP4Item(`----:${APPLE}:${name}`)).toStrictEqual(
            value,
          );
        } finally {
          reopened.dispose();
        }
      });
    }
  }
});
