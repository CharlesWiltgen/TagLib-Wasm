/**
 * The atom-to-property mapping is TagLib's native `namePropertyMap()`, exposed
 * through `getMP4AtomPropertyMap` (test-only) and `getMP4ItemProperty` (read
 * path). There is no duplicated TypeScript vocabulary to drift.
 */

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import type { RawMP4FreeformItem } from "../src/types/tags.ts";
import type { WasmFileHandle } from "../src/wasm.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const FREEFORM = "----:com.apple.iTunes:";
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

/** Open the M4A fixture on Emscripten and hand back the internal handle. */
async function openEmscripten(): Promise<{
  file: AudioFile;
  handle: WasmFileHandle;
}> {
  const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
  const file = await tl.open(new Uint8Array(await readFile(FIXTURE_PATH.m4a)));
  const { handle } = file as unknown as { handle: WasmFileHandle };
  return { file, handle };
}

/** The live freeform entries, or [] when the backend does not expose them. */
function liveFreeform(
  handle: WasmFileHandle,
  name: string,
): RawMP4FreeformItem | undefined {
  return (handle.getMP4FreeformItems?.() ?? []).find(
    (item) => item.mean === "com.apple.iTunes" && item.name === name,
  );
}

/** A value the atom's handler can represent: pairs, numbers, or text. */
function sampleValue(atom: string): string {
  if (atom === "trkn" || atom === "disk") return "5/10";
  return "1";
}

describe("MP4 native atom-property map (Emscripten)", () => {
  it("getMP4ItemProperty matches the protected namePropertyMap", async () => {
    const { file, handle } = await openEmscripten();
    try {
      const json = handle.getMP4AtomPropertyMap?.();
      expect(json).toBeTypeOf("string");
      const taglibMap = JSON.parse(json as string) as Record<string, string>;
      expect(Object.keys(taglibMap)).toHaveLength(72);
      for (const [atom, property] of Object.entries(taglibMap)) {
        expect(
          handle.getMP4ItemProperty?.(atom),
          `getMP4ItemProperty(${atom})`,
        ).toStrictEqual(property);
      }
      expect(handle.getMP4ItemProperty?.("zzzz")).toStrictEqual("");
    } finally {
      file.dispose();
    }
  });

  it("writes every mapped atom through the shared primitive", async () => {
    const { file, handle } = await openEmscripten();
    try {
      const json = handle.getMP4AtomPropertyMap?.();
      const taglibMap = JSON.parse(json as string) as Record<string, string>;
      for (const atom of Object.keys(taglibMap)) {
        const applied = handle.applyMP4AtomEdit?.(atom, 1, [
          encode(sampleValue(atom)),
        ]);
        expect(applied, `applyMP4AtomEdit(${atom})`).toStrictEqual(true);
        expect(handle.hasMP4Item?.(atom), `hasMP4Item(${atom})`).toStrictEqual(
          true,
        );
      }
    } finally {
      file.dispose();
    }
  });

  it("writes text, typed and foreign freeform atoms through the primitive", async () => {
    const { file, handle } = await openEmscripten();
    const UPC = `${FREEFORM}UPC`;
    try {
      expect(handle.applyMP4AtomEdit?.(UPC, 1, [encode("0123")])).toStrictEqual(
        true,
      );
      const text = liveFreeform(handle, "UPC");
      expect(text?.type).toStrictEqual(1);

      expect(
        handle.applyMP4AtomEdit?.(UPC, 21, [new Uint8Array([0, 0, 0, 1])]),
      ).toStrictEqual(true);
      const typed = liveFreeform(handle, "UPC");
      expect(typed?.type).toStrictEqual(21);

      const FOREIGN = "----:com.foo:LABEL";
      expect(
        handle.applyMP4AtomEdit?.(FOREIGN, 1, [encode("Acme")]),
      ).toStrictEqual(true);
      expect(handle.hasMP4Item?.(FOREIGN)).toStrictEqual(true);
    } finally {
      file.dispose();
    }
  });

  it("returns false for edits a string item cannot represent", async () => {
    const { file, handle } = await openEmscripten();
    try {
      expect(
        handle.applyMP4AtomEdit?.("trkn", 1, [encode("5"), encode("10")]),
      ).toStrictEqual(false);
      expect(
        handle.applyMP4AtomEdit?.("covr", 1, [encode("not-an-image")]),
      ).toStrictEqual(false);
      expect(handle.hasMP4Item?.("zzzz")).toStrictEqual(false);
    } finally {
      file.dispose();
    }
  });
});
