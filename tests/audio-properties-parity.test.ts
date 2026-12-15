/**
 * Thin-6 shared audio-property interpretation: hybrid WavPack and WMA Lossless
 * must report the same codec/container/lossless values on both bindings.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { TagLib } from "../src/taglib.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

const CASES = [
  {
    label: "hybrid WavPack",
    path: resolve("lib/taglib/tests/data/four_channels.wv"),
    codec: "WavPack",
    containerFormat: "WavPack",
    isLossless: false,
  },
  {
    label: "WMA Lossless",
    path: resolve("lib/taglib/tests/data/lossless.wma"),
    codec: "WMALossless",
    containerFormat: "ASF",
    isLossless: true,
  },
] as const;

describe("audio properties parity", () => {
  for (const backend of BACKENDS) {
    for (const testCase of CASES) {
      it(`[${backend}] ${testCase.label} reports the shared interpretation`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const bytes = new Uint8Array(await readFile(testCase.path));
        const file = await tl.open(bytes);
        try {
          const props = file.audioProperties();
          expect(props?.codec).toStrictEqual(testCase.codec);
          expect(props?.containerFormat).toStrictEqual(
            testCase.containerFormat,
          );
          expect(props?.isLossless).toStrictEqual(testCase.isLossless);
        } finally {
          file.dispose();
        }
      });
    }
  }

  for (const testCase of CASES) {
    it(`${testCase.label} reads identically on both backends`, async () => {
      const readings = [];
      for (const backend of BACKENDS) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const bytes = new Uint8Array(await readFile(testCase.path));
        const file = await tl.open(bytes);
        try {
          readings.push(file.audioProperties() ?? null);
        } finally {
          file.dispose();
        }
      }
      expect(readings[0]).toStrictEqual(readings[1]);
    });
  }
});
