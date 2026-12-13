/**
 * The native delta decoders reject malformed entries BEFORE any mutation.
 *
 * A decoder that skips a malformed entry turns a broken wire into a
 * successful empty plan (Embind) or into a removal (WASI: a missing `values`
 * read as `[]`). Both backends must fail the save instead, and the explicit
 * bare-array property form stays supported on the Embind wire.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { writeTagsToWasm } from "../src/runtime/wasi-adapter/wasm-io.ts";
import { loadUnifiedTagLibModule } from "../src/runtime/unified-loader/index.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

type TagData = Parameters<typeof writeTagsToWasm>[2];

describe("the native delta decoders reject malformed entries", () => {
  it("[wasi] rejects missing values, a missing key, and an unknown pair family", async () => {
    using wasi = await loadWasiHost({});
    const bytes = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const malformed: TagData[] = [
      { _delta: [{ key: "TITLE" }] } as unknown as TagData,
      { _delta: [{ values: ["x"] }] } as unknown as TagData,
      {
        _delta: [
          {
            family: "bogus",
            slot: "number",
            values: ["3"],
            remove: false,
            seq: 1,
          },
        ],
      } as unknown as TagData,
    ];
    for (const tags of malformed) {
      expect(
        writeTagsToWasm(wasi, bytes, tags),
        `a malformed entry must fail the save: ${JSON.stringify(tags)}`,
      ).toBeNull();
    }
  });

  it("[wasi] still accepts a valid delta", async () => {
    using wasi = await loadWasiHost({});
    const bytes = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const saved = writeTagsToWasm(wasi, bytes, {
      _delta: [{ key: "TITLE", values: ["Valid"], remove: false }],
    } as unknown as TagData);
    expect(saved).not.toBeNull();
  });

  it("[emscripten] rejects malformed setDelta entries and keeps the bare-array form", async () => {
    const module = await loadUnifiedTagLibModule({
      forceWasmType: "emscripten",
    });
    const handle = module.createFileHandle() as unknown as {
      loadFromBuffer(data: Uint8Array): boolean;
      setDelta(
        entries: unknown,
        pairEntries: unknown,
      ): { ok: boolean; code: string };
      destroy(): void;
    };
    const bytes = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    expect(handle.loadFromBuffer(bytes)).toBe(true);
    try {
      const invalid: Array<[unknown, unknown, string]> = [
        [[{ key: "TITLE" }], [], "missing values"],
        [[{ values: ["x"] }], [], "missing key"],
        [[{ key: "TITLE", values: "x" }], [], "values is not an array"],
        [[{ key: "", values: ["x"] }], [], "empty key"],
        [
          [],
          [
            {
              family: "bogus",
              slot: "number",
              values: ["3"],
              remove: false,
              seq: 1,
            },
          ],
          "unknown pair family",
        ],
        [
          [],
          [
            {
              family: "track",
              slot: "bogus",
              values: ["3"],
              remove: false,
              seq: 1,
            },
          ],
          "unknown pair slot",
        ],
      ];
      for (const [entries, pairs, label] of invalid) {
        expect(handle.setDelta(entries, pairs).ok, label).toBe(false);
      }
      // The explicitly supported bare-array property form is still a valid
      // property-map write.
      expect(handle.setDelta([["TITLE", ["Bare"]]], []).ok).toBe(true);
      expect(
        handle.setDelta(
          [{ key: "TITLE", values: ["Object"], remove: false, tagSet: true }],
          [],
        ).ok,
      ).toBe(true);
    } finally {
      handle.destroy();
    }
  });
});
