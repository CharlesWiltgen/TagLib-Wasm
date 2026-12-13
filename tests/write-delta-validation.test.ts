/**
 * The native owner-diff decoders reject malformed entries BEFORE any mutation.
 *
 * The save wire is the computed per-owner diff (`_owners`): one discriminated
 * shape, `{owner, entries: [{key, values}]}`, with `values` always a bare
 * string list (an empty list is the only removal spelling). A decoder that
 * skips a malformed entry would turn a broken wire into a successful empty
 * plan (Embind) or into a removal (WASI: a missing `values` read as `[]`).
 * Both backends must fail the save instead, and the explicit bare top-level
 * property form stays supported.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { writeTagsToWasm } from "../src/runtime/wasi-adapter/wasm-io.ts";
import { loadUnifiedTagLibModule } from "../src/runtime/unified-loader/index.ts";
import { encodeTagData } from "../src/msgpack/encoder.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

type TagData = Parameters<typeof writeTagsToWasm>[2];

/** One malformed or valid `_owners` payload with a label for the failure. */
function malformedPayloads(): Array<[string, TagData]> {
  return [
    [
      "missing values",
      {
        _owners: [{ owner: "ID3v2", entries: [{ key: "TITLE" }] }],
      } as unknown as TagData,
    ],
    [
      "missing key",
      {
        _owners: [{ owner: "ID3v2", entries: [{ values: ["x"] }] }],
      } as unknown as TagData,
    ],
    [
      "values is not an array",
      {
        _owners: [{ owner: "ID3v2", entries: [{ key: "TITLE", values: "x" }] }],
      } as unknown as TagData,
    ],
    [
      "empty key",
      {
        _owners: [{ owner: "ID3v2", entries: [{ key: "", values: ["x"] }] }],
      } as unknown as TagData,
    ],
    [
      "unknown entry field",
      {
        _owners: [
          {
            owner: "ID3v2",
            entries: [{ key: "TITLE", values: ["V"], remove: false }],
          },
        ],
      } as unknown as TagData,
    ],
    [
      "owner without entries",
      { _owners: [{ owner: "ID3v2" }] } as unknown as TagData,
    ],
    [
      "owners is not an array",
      { _owners: { owner: "ID3v2" } } as unknown as TagData,
    ],
  ];
}

describe("the native owner-diff decoders reject malformed entries", () => {
  it("[wasi] rejects every malformed diff shape", async () => {
    using wasi = await loadWasiHost({});
    const bytes = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    for (const [label, tags] of malformedPayloads()) {
      expect(
        writeTagsToWasm(wasi, bytes, tags),
        `a malformed entry must fail the save (${label})`,
      ).toBeNull();
    }
  });

  it("[wasi] still accepts a valid computed diff and the bare property form", async () => {
    using wasi = await loadWasiHost({});
    const bytes = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    expect(
      writeTagsToWasm(wasi, bytes, {
        _owners: [
          { owner: "ID3v2", entries: [{ key: "TITLE", values: ["Valid"] }] },
        ],
      } as unknown as TagData),
    ).not.toBeNull();
    expect(
      writeTagsToWasm(wasi, bytes, {
        TITLE: ["Bare"],
      } as unknown as TagData),
    ).not.toBeNull();
  });

  it("[emscripten] rejects the same malformed entries without mutating", async () => {
    const module = await loadUnifiedTagLibModule({
      forceWasmType: "emscripten",
    });
    const handle = module.createFileHandle() as unknown as {
      loadFromBuffer(data: Uint8Array): boolean;
      writeShim(tags: Uint8Array): number;
      getBuffer(): Uint8Array;
      destroy(): void;
    };
    const bytes = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    expect(handle.loadFromBuffer(bytes)).toBe(true);
    try {
      for (const [label, tags] of malformedPayloads()) {
        expect(
          handle.writeShim(encodeTagData(tags)),
          `a malformed entry must fail the save (${label})`,
        ).not.toBe(0);
        expect(
          handle.getBuffer(),
          `the rejected save must not mutate (${label})`,
        ).toStrictEqual(bytes);
      }
      // The explicitly supported bare top-level property form is still a valid
      // property-map write on this wire.
      expect(
        handle.writeShim(encodeTagData({ _owners: [] } as unknown as TagData)),
      ).toBe(0);
      expect(
        handle.writeShim(
          encodeTagData({ TITLE: ["Bare"] } as unknown as TagData),
        ),
      ).toBe(0);
    } finally {
      handle.destroy();
    }
  });
});
