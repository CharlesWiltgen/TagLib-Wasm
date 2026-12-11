/**
 * The TypeScript ownership table is TagLib's, validated in both directions on
 * Emscripten against the protected `namePropertyMap` exposed by the test-only
 * `getMP4AtomPropertyMap` subclass binding (ADR-010 decision 7).
 *
 * Every TagLib entry must be present, every table entry must write its atom
 * through the shared primitive, and the typed/freeform owner rules must agree
 * with what the live item map holds.
 */

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import {
  atomFields,
  isTextFreeform,
  MP4_ATOM_PROPERTY,
} from "../src/taglib/mp4-atom-fields.ts";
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

describe("MP4_ATOM_PROPERTY vs TagLib (Emscripten)", () => {
  it("matches the protected namePropertyMap in both directions", async () => {
    const { file, handle } = await openEmscripten();
    try {
      const json = handle.getMP4AtomPropertyMap?.();
      expect(json).toBeTypeOf("string");
      const taglibMap = JSON.parse(json as string) as Record<string, string>;
      expect(Object.keys(taglibMap)).toHaveLength(72);
      expect(MP4_ATOM_PROPERTY.size).toStrictEqual(72);
      // Same key set and same values: every TagLib entry is in the table and
      // the table adds nothing TagLib does not name.
      expect(Object.fromEntries(MP4_ATOM_PROPERTY)).toStrictEqual(taglibMap);
    } finally {
      file.dispose();
    }
  });

  it("writes every table entry's atom through the shared primitive", async () => {
    const { file, handle } = await openEmscripten();
    try {
      for (const atom of MP4_ATOM_PROPERTY.keys()) {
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

  it("writes the freeform owners and reports the typed atom unowned", async () => {
    const { file, handle } = await openEmscripten();
    const UPC = `${FREEFORM}UPC`;
    try {
      expect(handle.applyMP4AtomEdit?.(UPC, 1, [encode("0123")])).toStrictEqual(
        true,
      );
      const text = liveFreeform(handle, "UPC");
      expect(text?.type).toStrictEqual(1);
      expect(isTextFreeform(UPC, text?.type)).toStrictEqual(true);
      expect(atomFields(UPC, text?.type)).toStrictEqual(["barcode"]);

      expect(
        handle.applyMP4AtomEdit?.(UPC, 21, [new Uint8Array([0, 0, 0, 1])]),
      ).toStrictEqual(true);
      const typed = liveFreeform(handle, "UPC");
      expect(typed?.type).toStrictEqual(21);
      expect(atomFields(UPC, typed?.type)).toStrictEqual([]);

      const FOREIGN = "----:com.foo:LABEL";
      expect(
        handle.applyMP4AtomEdit?.(FOREIGN, 1, [encode("Acme")]),
      ).toStrictEqual(true);
      expect(handle.hasMP4Item?.(FOREIGN)).toStrictEqual(true);
      expect(atomFields(FOREIGN, 1)).toStrictEqual([]);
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
