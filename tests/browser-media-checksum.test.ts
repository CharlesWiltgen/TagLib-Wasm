/**
 * @fileoverview GitHub #29 (taglib-ihi0): the browser bundles substitute a
 * throwing `getPlatformIO()`, and `mediaChecksum()` used to resolve it eagerly
 * for every call — including `Uint8Array` and `File` inputs, whose bytes are in
 * hand and need no filesystem. The mock below is that browser stub: a call that
 * does not need IO must never reach it.
 */

import { readFileSync } from "node:fs";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../src/runtime/platform-io.ts", () => ({
  getPlatformIO: () => {
    throw new Error("Filesystem operations are not available in the browser.");
  },
  createPlatformIOFor: () => {
    throw new Error("Filesystem operations are not available in the browser.");
  },
  _setPlatformIOForTesting: () => {},
  _resetPlatformIO: () => {},
}));

import { TagLib } from "../src/taglib.ts";

const FLAC_PATH = "tests/test-files/flac/kiss-snippet.flac";

it("hashes in-memory inputs without resolving platform IO", async () => {
  const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
  const bytes = new Uint8Array(readFileSync(FLAC_PATH));

  for (const input of [bytes, new File([bytes], "kiss-snippet.flac")]) {
    const file = await taglib.open(input);
    try {
      const sum = await file.mediaChecksum();
      expect(sum.source).toStrictEqual("audio-payload");
      expect(sum.algorithm).toStrictEqual("sha256");
      expect(sum.hex).toHaveLength(64);
      expect(sum.bytesHashed).toBeGreaterThan(0);

      // `basis: "pcm"` reaches `streamInfoWindow`, the other IO-capable
      // branch; a lazily-passed resolver must stay untouched there too.
      const pcm = await file.mediaChecksum({ basis: "pcm" });
      expect(pcm.source).toStrictEqual("flac-streaminfo-md5");
      expect(pcm.algorithm).toStrictEqual("md5");
      expect(pcm.hex).toHaveLength(32);
    } finally {
      file.dispose();
    }
  }
});
