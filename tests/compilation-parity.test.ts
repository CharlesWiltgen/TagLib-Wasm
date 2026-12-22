/**
 * @fileoverview COMPILATION boolean wire contract (taglib-c9b).
 *
 * Pinned contract: COMPILATION is "1"/"0" strings end to end on the raw
 * surface (properties(), getProperty) and a boolean on the typed surface
 * (readExtendedTag — what readTags/scanFolder use). Both backends must
 * agree: a value written by WASI reads identically on Emscripten and vice
 * versa.
 *
 * Regression (2026-08-18): the WASI FIELD_BOOLEAN branch serialized
 * COMPILATION as an mpack bool, so WASI's raw surface showed "true"/"false"
 * (String(bool)) and the typed surface read a written-true COMPILATION as
 * false. The Emscripten instances in this file are the BASELINE — the
 * defect is one-backend; every WASI assertion below failed against the
 * pre-fix binary while its Emscripten twin passed (observed 2026-08-18).
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { readExtendedTag } from "../src/utils/tag-mapping.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const OTHER: Record<string, "wasi" | "emscripten"> = {
  wasi: "emscripten",
  emscripten: "wasi",
};

describe("COMPILATION boolean contract (taglib-c9b)", () => {
  it("reads the words that other programs write, and no flag from any other text", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "wasi" });
    const src = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const read = ["yes", "TRUE", "No", "false", "maybe", "constructor"].map(
      async (text) => {
        using file = await taglib.open(src.slice());
        file.setProperty("COMPILATION", text);
        return readExtendedTag(file).compilation;
      },
    );
    expect(await Promise.all(read)).toStrictEqual([
      true,
      true,
      false,
      false,
      undefined,
      undefined,
    ]);
  });

  for (const backend of BACKENDS) {
    for (const format of ["mp3", "flac", "m4a"] as const) {
      it(`${backend}: typed boolean and canonical '1'/'0' raw surface (${format})`, async () => {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        const src = new Uint8Array(await readFile(FIXTURE_PATH[format]));

        // Write true.
        using written = await taglib.open(new Uint8Array(src));
        written.setProperties({ compilation: ["1"] });
        written.save();
        const buf = written.getFileBuffer();

        using file = await taglib.open(buf);
        expect(readExtendedTag(file).compilation).toStrictEqual(true);
        expect(file.properties().compilation).toStrictEqual(["1"]);
        expect(file.getProperty("COMPILATION")).toStrictEqual(["1"]);

        // Write false.
        using writtenFalse = await taglib.open(buf);
        writtenFalse.setProperties({ compilation: ["0"] });
        writtenFalse.save();
        const bufFalse = writtenFalse.getFileBuffer();

        using fileFalse = await taglib.open(bufFalse);
        expect(readExtendedTag(fileFalse).compilation).toStrictEqual(false);
        expect(fileFalse.properties().compilation).toStrictEqual(["0"]);
        expect(fileFalse.getProperty("COMPILATION")).toStrictEqual(["0"]);
      });

      it(`${backend}: written bytes read identically by the other backend (${format})`, async () => {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        const src = new Uint8Array(await readFile(FIXTURE_PATH[format]));

        using written = await taglib.open(new Uint8Array(src));
        written.setProperties({ compilation: ["1"] });
        written.save();
        const buf = written.getFileBuffer();

        const other = await TagLib.initialize({
          forceWasmType: OTHER[backend],
        });
        using file = await other.open(buf);
        expect(readExtendedTag(file).compilation).toStrictEqual(true);
        expect(file.properties().compilation).toStrictEqual(["1"]);
        expect(file.getProperty("COMPILATION")).toStrictEqual(["1"]);
      });

      it.each(["true", " 1 "])(
        `${backend}: COMPILATION '%s' reads as compilation=true (flac)`,
        async (text) => {
          const taglib = await TagLib.initialize({ forceWasmType: backend });
          const src = new Uint8Array(await readFile(FIXTURE_PATH.flac));

          // Non-canonical disk values, as other tools write them.
          // Raw property transport is verbatim on both backends; the typed
          // mapper accepts both spellings (taglib-c9b).
          using written = await taglib.open(new Uint8Array(src));
          written.setProperty("COMPILATION", text);
          written.save();
          const buf = written.getFileBuffer();

          using file = await taglib.open(buf);
          expect(readExtendedTag(file).compilation).toStrictEqual(true);
        },
      );
    }
  }
});
