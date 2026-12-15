/**
 * Property transport parity: valid ----: fields survive unrelated edits,
 * ASCII-only property identity, NUL-safe keys, one value contract for typed
 * setProperty, and high-cardinality projection decoding.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { readExtendedTag } from "../src/utils/tag-mapping.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { patchFlacComments } from "./test-utils.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

describe("property transport parity fixes", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a valid ----: field survives an unrelated setProperties`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const seeded = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [["----:CUSTOM", "keep"]],
        [],
      );
      const file = await taglib.open(seeded);
      let saved: Uint8Array;
      try {
        expect(file.properties()["----:CUSTOM"]).toStrictEqual(["keep"]);
        file.setProperties({ title: ["Changed Title"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        expect(reopened.getProperty("----:CUSTOM")).toStrictEqual(["keep"]);
        expect(reopened.getProperty("title")).toStrictEqual(["Changed Title"]);
        reopened.setProperty("----:CUSTOM", "updated");
        expect(reopened.save()).toStrictEqual(true);
        saved = reopened.getFileBuffer();
      } finally {
        reopened.dispose();
      }
      const final = await taglib.open(saved);
      try {
        expect(final.getProperty("----:CUSTOM")).toStrictEqual(["updated"]);
      } finally {
        final.dispose();
      }
    });

    it(`[${backend}] non-ASCII TXXX descriptions stay distinct across writes and removal`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const seedFile = await taglib.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      let seed: Uint8Array;
      try {
        seedFile.setProperties({
          STRAßE: ["eins"],
          STRASSE: ["zwei"],
        });
        expect(seedFile.save()).toStrictEqual(true);
        seed = seedFile.getFileBuffer();
      } finally {
        seedFile.dispose();
      }

      const check = async (edit: (file: AudioFile) => void) => {
        const file = await taglib.open(seed.slice());
        let out: Uint8Array;
        try {
          edit(file);
          expect(file.save()).toStrictEqual(true);
          out = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await taglib.open(out);
        try {
          const props = reopened.properties() as Record<string, string[]>;
          return { strasseSharp: props["STRAßE"], strasse: props.STRASSE };
        } finally {
          reopened.dispose();
        }
      };

      expect(
        await check((file) => file.setProperty("STRAßE", "single")),
      ).toStrictEqual({
        strasseSharp: ["single"],
        strasse: ["zwei"],
      });
      expect(
        await check((file) => file.setProperties({ STRAßE: ["bulk"] })),
      ).toStrictEqual({ strasseSharp: ["bulk"], strasse: ["zwei"] });
      expect(
        await check((file) => file.removeProperty("STRAßE")),
      ).toStrictEqual({ strasseSharp: undefined, strasse: ["zwei"] });
      expect(
        await check((file) => file.setProperties({ STRAßE: [] })),
      ).toStrictEqual({ strasseSharp: undefined, strasse: ["zwei"] });
    });

    it(`[${backend}] an embedded NUL in a property key cannot erase the prefix field`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      let saved: Uint8Array;
      try {
        expect(file.getProperty("title")).toStrictEqual(["Kiss"]);
        file.removeProperty("TITLE\0OTHER");
        file.setProperty("TITLE\0OTHER", "x");
        expect(file.getProperty("title")).toStrictEqual(["Kiss"]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        expect(reopened.getProperty("title")).toStrictEqual(["Kiss"]);
      } finally {
        reopened.dispose();
      }
    });

    for (const format of ["m4a", "flac"] as const) {
      it(`[${backend}] setProperty boolean compilation follows the canonical 0/1 contract [${format}]`, async () => {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        const source = new Uint8Array(await readFile(FIXTURE_PATH[format]));

        const writer = await taglib.open(source.slice());
        let trueBytes: Uint8Array;
        try {
          writer.setProperty("compilation", true);
          expect(readExtendedTag(writer).compilation).toStrictEqual(true);
          expect(writer.getProperty("compilation")).toStrictEqual(["1"]);
          expect(writer.save()).toStrictEqual(true);
          trueBytes = writer.getFileBuffer();
        } finally {
          writer.dispose();
        }
        const trueReader = await taglib.open(trueBytes.slice());
        try {
          expect(readExtendedTag(trueReader).compilation).toStrictEqual(true);
          expect(trueReader.getProperty("compilation")).toStrictEqual(["1"]);
        } finally {
          trueReader.dispose();
        }

        const falseWriter = await taglib.open(trueBytes.slice());
        let falseBytes: Uint8Array;
        try {
          falseWriter.setProperty("compilation", false);
          expect(readExtendedTag(falseWriter).compilation).toStrictEqual(false);
          expect(falseWriter.getProperty("compilation")).toStrictEqual(["0"]);
          expect(falseWriter.save()).toStrictEqual(true);
          falseBytes = falseWriter.getFileBuffer();
        } finally {
          falseWriter.dispose();
        }
        const falseReader = await taglib.open(falseBytes);
        try {
          expect(readExtendedTag(falseReader).compilation).toStrictEqual(false);
          expect(falseReader.getProperty("compilation")).toStrictEqual(["0"]);
        } finally {
          falseReader.dispose();
        }
      });
    }

    it(`[${backend}] high-cardinality FLAC properties survive save and reopen`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const props: Record<string, string[]> = {};
      for (let i = 0; i < 1001; i++) {
        props[`FIELD_${String(i).padStart(4, "0")}`] = [`value-${i}`];
      }
      const many = Array.from({ length: 10_001 }, (_, i) => `v${i}`);
      props.MULTI = many;
      const file = await taglib.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      try {
        file.setProperties(props);
        expect(file.save()).toStrictEqual(true);
        expect(file.getProperty("FIELD_1000")).toStrictEqual(["value-1000"]);
        const reopened = await taglib.open(file.getFileBuffer());
        try {
          expect(reopened.getProperty("FIELD_0000")).toStrictEqual(["value-0"]);
          expect(reopened.getProperty("FIELD_1000")).toStrictEqual([
            "value-1000",
          ]);
          expect(reopened.getProperty("MULTI")).toStrictEqual(many);
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    });
  }
});
