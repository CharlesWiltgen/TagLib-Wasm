/**
 * Thin-6 cleanup: the public MP4 exact getter applies one freeform key grammar
 * before either binding reads, so malformed atoms cannot diverge by backend.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const APPLE_MEAN = "com.apple.iTunes";

/** Replace the freeform atom name "MOOD" with the colon-bearing "M:OD". */
function renameMoodAtom(bytes: Uint8Array): Uint8Array {
  const patch = new TextEncoder().encode("MOOD");
  const colon = new TextEncoder().encode(":")[0];
  let matches = 0;
  let first = -1;
  outer: for (let i = 0; i <= bytes.length - patch.length; i++) {
    for (let j = 0; j < patch.length; j++) {
      if (bytes[i + j] !== patch[j]) continue outer;
    }
    matches++;
    if (first === -1) first = i;
  }
  expect(matches).toStrictEqual(1);
  expect(first).toBeGreaterThanOrEqual(0);
  const copy = bytes.slice();
  copy[first + 1] = colon;
  return copy;
}

describe("MP4 exact getter freeform grammar", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects a colon-bearing freeform atom name on the public getter`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seedFile = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let seed: Uint8Array;
      try {
        seedFile.setMP4FreeformItems([
          {
            mean: APPLE_MEAN,
            name: "MOOD",
            type: "utf8",
            value: "keep",
          },
        ]);
        expect(seedFile.save()).toStrictEqual(true);
        seed = renameMoodAtom(seedFile.getFileBuffer());
      } finally {
        seedFile.dispose();
      }

      const file = await tl.open(seed);
      try {
        expect(
          file.getMP4Item(`----:${APPLE_MEAN}:M:OD`),
          `${backend}: malformed freeform key was not rejected at the public getter`,
        ).toBeUndefined();
        expect(file.getMP4FreeformItems()).toStrictEqual([]);
        expect(file.getMP4Item(`----:${APPLE_MEAN}:`)).toBeUndefined();
        expect(file.getMP4Item(`----:${APPLE_MEAN}`)).toBeUndefined();
        expect(file.getMP4Item("abc")).toBeUndefined();
        expect(file.getMP4Item("abcde")).toBeUndefined();
      } finally {
        file.dispose();
      }
    });
  }
});
