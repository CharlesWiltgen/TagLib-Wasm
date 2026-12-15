/**
 * Exact-atom writes reach TagLib's mapped MP4 item handlers through the public
 * item API: text, integer, unsigned, boolean, pair, and freeform atoms use the
 * native item type each handler serializes.
 */

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { MetadataError } from "../src/errors.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

const MAPPED_SAMPLES: Array<[atom: string, value: string]> = [
  ["©nam", "Exact Title"],
  ["trkn", "5/10"],
  ["tvsn", "2"],
  ["tmpo", "120"],
  ["cpil", "1"],
  ["©mvi", "2"],
];

describe("MP4 exact-atom mapped handlers", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] writes and reads every mapped handler type`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let saved: Uint8Array;
      try {
        for (const [atom, value] of MAPPED_SAMPLES) {
          file.setMP4Item(atom, value);
          expect(file.getMP4Item(atom), `pending ${atom}`).toStrictEqual(value);
        }
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        for (const [atom, value] of MAPPED_SAMPLES) {
          expect(reopened.getMP4Item(atom), `reopened ${atom}`).toStrictEqual(
            value,
          );
        }
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] rejects complex atoms through the public item API`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        expectThrows(
          () => file.setMP4Item("covr", "not-an-image"),
          MetadataError,
        );
        expectThrows(() => file.setMP4Item("stem", "1"), MetadataError);
      } finally {
        file.dispose();
      }
    });
  }
});
