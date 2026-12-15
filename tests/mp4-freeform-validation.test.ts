/**
 * Thin-4 MP4 cleanup: embedded-NUL atom-name rejection, BOM preservation in
 * typed freeform UTF-8 reads, and the documented mixed-case property-write
 * limit with the exact-item alternative.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { MetadataError } from "../src/errors.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const ITUNNORM = "----:com.apple.iTunes:iTunNORM";

function bytesContain(bytes: Uint8Array, text: string): boolean {
  return new TextDecoder("latin1").decode(bytes).includes(text);
}

function expectMetadataError(operation: () => void): string {
  let caught: unknown;
  try {
    operation();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MetadataError);
  return (caught as MetadataError).message;
}

describe("MP4 embedded-NUL atom names", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects NUL in exact atoms and leaves a prefix atom untouched`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let seed: Uint8Array;
      try {
        seeded.setMP4FreeformItems([
          {
            mean: "com.apple.iTunes",
            name: "MOOD",
            type: "utf8",
            value: "keep",
          },
        ]);
        expect(seeded.save()).toStrictEqual(true);
        seed = seeded.getFileBuffer();
      } finally {
        seeded.dispose();
      }

      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        expectMetadataError(() =>
          file.setMP4Item("----:com.apple.iTunes:MOOD\0OTHER", "bad"),
        );
        expectMetadataError(() => file.setMP4Item("\0abc", "bad"));
        expectMetadataError(() =>
          file.removeMP4Item("----:com.apple.iTunes:MOOD\0OTHER"),
        );
        expectMetadataError(() =>
          file.setMP4FreeformItems([
            {
              mean: "com.apple.iTunes",
              name: "GOOD",
              type: "utf8",
              value: "must-not-apply",
            },
            {
              mean: "com.apple.iTunes",
              name: "MOOD\0OTHER",
              type: "utf8",
              value: "bad",
            },
          ]),
        );
        expectMetadataError(() =>
          file.setMP4FreeformItems([
            {
              mean: "com.apple.iTunes\0OTHER",
              name: "NEW",
              type: "utf8",
              value: "bad",
            },
          ]),
        );
        expect(
          file.getMP4Item("----:com.apple.iTunes:MOOD"),
          `${backend}: a rejected NUL edit mutated the prefix atom`,
        ).toStrictEqual("keep");
        expect(
          file.getMP4FreeformItems().map((item) => item.name),
          `${backend}: the rejected list applied an entry`,
        ).toStrictEqual(["MOOD"]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const reopened = await tl.open(saved);
      try {
        expect(reopened.getMP4Item("----:com.apple.iTunes:MOOD")).toStrictEqual(
          "keep",
        );
        expect(
          reopened.getMP4FreeformItems().map((item) => item.name),
        ).toStrictEqual(["MOOD"]);
      } finally {
        reopened.dispose();
      }
    });
  }

  it("produces the same error message on both backends", async () => {
    const errors: Record<string, string[]> = {};
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        errors[backend] = [
          expectMetadataError(() =>
            file.setMP4Item("----:com.apple.iTunes:MOOD\0OTHER", "x"),
          ),
          expectMetadataError(() => file.setMP4Item("\0abc", "x")),
          expectMetadataError(() =>
            file.setMP4FreeformItems([
              {
                mean: "com.apple.iTunes",
                name: "MOOD\0OTHER",
                type: "utf8",
                value: "x",
              },
            ]),
          ),
        ];
      } finally {
        file.dispose();
      }
    }
    expect(errors.wasi).toStrictEqual(errors.emscripten);
  });
});

describe("MP4 freeform UTF-8 BOM", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] preserves a leading BOM on typed and exact reads`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const value = "\uFEFFleading-bom";
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let saved: Uint8Array;
      try {
        file.setMP4FreeformItems([
          {
            mean: "com.apple.iTunes",
            name: "BOM_TEXT",
            type: "utf8",
            value,
          },
        ]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const reopened = await tl.open(saved);
      try {
        const item = reopened
          .getMP4FreeformItems()
          .find((entry) => entry.name === "BOM_TEXT");
        expect(item?.type).toStrictEqual("utf8");
        expect(item?.value, "typed read stripped the BOM").toStrictEqual(value);
        expect(
          reopened.getMP4Item("----:com.apple.iTunes:BOM_TEXT"),
          "exact read disagrees with the typed read",
        ).toStrictEqual(value);
      } finally {
        reopened.dispose();
      }
    });
  }
});

describe("MP4 mixed-case property writes", () => {
  for (const backend of BACKENDS) {
    it.fails(`[${backend}] property edits land on the existing mixed-case atom, as exact-item edits do [taglib-mfmy.5 2d]`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeded = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let seed: Uint8Array;
      try {
        seeded.setMP4Item(ITUNNORM, "OLD");
        expect(seeded.save()).toStrictEqual(true);
        seed = seeded.getFileBuffer();
      } finally {
        seeded.dispose();
      }

      const propertyWriter = await tl.open(seed.slice());
      let propertyWritten: Uint8Array;
      try {
        propertyWriter.setProperty("appleSoundCheck", "NEW-PROPERTY");
        expect(propertyWriter.save()).toStrictEqual(true);
        propertyWritten = propertyWriter.getFileBuffer();
      } finally {
        propertyWriter.dispose();
      }
      const propertyReader = await tl.open(propertyWritten);
      try {
        expect(
          propertyReader.getProperty("appleSoundCheck"),
          `${backend}: the property write did not replace the mixed-case atom`,
        ).toStrictEqual(["NEW-PROPERTY"]);
        expect(bytesContain(propertyWritten, "iTunNORM")).toStrictEqual(true);
        expect(
          bytesContain(propertyWritten, "ITUNNORM"),
          `${backend}: the property write added an upper-cased twin`,
        ).toStrictEqual(false);
      } finally {
        propertyReader.dispose();
      }

      const remover = await tl.open(seed.slice());
      let removed: Uint8Array;
      try {
        remover.removeProperty("appleSoundCheck");
        expect(remover.save()).toStrictEqual(true);
        removed = remover.getFileBuffer();
      } finally {
        remover.dispose();
      }
      const removedReader = await tl.open(removed);
      try {
        expect(
          removedReader.getProperty("appleSoundCheck"),
          `${backend}: removeProperty left the mixed-case atom behind`,
        ).toBeUndefined();
      } finally {
        removedReader.dispose();
      }

      const exactWriter = await tl.open(seed.slice());
      let exactReplaced: Uint8Array;
      try {
        exactWriter.setMP4Item(ITUNNORM, "NEW-EXACT");
        expect(exactWriter.save()).toStrictEqual(true);
        exactReplaced = exactWriter.getFileBuffer();
      } finally {
        exactWriter.dispose();
      }
      const exactReader = await tl.open(exactReplaced);
      try {
        expect(exactReader.getMP4Item(ITUNNORM)).toStrictEqual("NEW-EXACT");
        expect(exactReader.getProperty("appleSoundCheck")).toStrictEqual([
          "NEW-EXACT",
        ]);
        expect(bytesContain(exactReplaced, "ITUNNORM")).toStrictEqual(false);
      } finally {
        exactReader.dispose();
      }

      const exactRemover = await tl.open(exactReplaced);
      let exactRemoved: Uint8Array;
      try {
        exactRemover.removeMP4Item(ITUNNORM);
        expect(exactRemover.save()).toStrictEqual(true);
        exactRemoved = exactRemover.getFileBuffer();
      } finally {
        exactRemover.dispose();
      }
      const exactRemovedReader = await tl.open(exactRemoved);
      try {
        expect(exactRemovedReader.getMP4Item(ITUNNORM)).toBeUndefined();
        expect(
          exactRemovedReader.getProperty("appleSoundCheck"),
        ).toBeUndefined();
      } finally {
        exactRemovedReader.dispose();
      }
    });
  }
});

const APPLE_MEAN = "com.apple.iTunes";

function freeformValueKey(value: unknown): unknown {
  return value instanceof Uint8Array ? Array.from(value) : value;
}

describe("MP4 mixed-width integer freeform values", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] reads and rewrites one type-21 atom holding 2-byte and 4-byte ints`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let saved: Uint8Array;
      try {
        file.setMP4FreeformItems([
          {
            mean: APPLE_MEAN,
            name: "MIXED_INT",
            type: "other",
            typeCode: 21,
            value: new Uint8Array([0, 7]),
          },
          {
            mean: APPLE_MEAN,
            name: "MIXED_INT",
            type: "other",
            typeCode: 21,
            value: new Uint8Array([0xff, 0xfe, 0x1d, 0xc0]),
          },
        ]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const reopened = await tl.open(saved);
      let rewritten: Uint8Array;
      try {
        const items = reopened.getMP4FreeformItems();
        const integer = items.find((item) => item.type === "integer");
        const other = items.find((item) => item.type === "other");
        expect(integer?.value).toStrictEqual(-123456);
        expect(other?.typeCode).toStrictEqual(21);
        expect(freeformValueKey(other?.value)).toStrictEqual([0, 7]);
        // Reading the atom back yields one integer and one other:21 member;
        // the same native AtomDataType 21 must accept that list again.
        reopened.setMP4FreeformItems(items);
        expect(reopened.save()).toStrictEqual(true);
        rewritten = reopened.getFileBuffer();
      } finally {
        reopened.dispose();
      }

      const again = await tl.open(rewritten);
      try {
        const items = again.getMP4FreeformItems();
        expect(
          items.some(
            (item) => item.type === "integer" && item.value === -123456,
          ),
        ).toStrictEqual(true);
        const other = items.find((item) => item.type === "other");
        expect(other?.typeCode).toStrictEqual(21);
        expect(freeformValueKey(other?.value)).toStrictEqual([0, 7]);
      } finally {
        again.dispose();
      }
    });
  }
});

describe("MP4 edits keep mapped binary freeform atoms", () => {
  async function seedBinaryBarcode(tl: TagLib): Promise<Uint8Array> {
    const seeded = await tl.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    try {
      seeded.setMP4FreeformItems([
        {
          mean: APPLE_MEAN,
          name: "BARCODE",
          type: "jpeg",
          value: new Uint8Array([1, 2, 3, 4]),
        },
      ]);
      expect(seeded.properties().barcode).toStrictEqual([]);
      expect(seeded.save()).toStrictEqual(true);
      return seeded.getFileBuffer();
    } finally {
      seeded.dispose();
    }
  }

  function hasBinaryBarcode(file: {
    getMP4FreeformItems(): Array<{
      name: string;
      type: string;
      value: unknown;
    }>;
  }): boolean {
    return file
      .getMP4FreeformItems()
      .some(
        (item) =>
          item.name === "BARCODE" &&
          item.type === "jpeg" &&
          item.value instanceof Uint8Array &&
          item.value.length === 4 &&
          item.value[0] === 1 &&
          item.value[1] === 2 &&
          item.value[2] === 3 &&
          item.value[3] === 4,
      );
  }

  for (const backend of BACKENDS) {
    it.fails(`[${backend}] setProperties, scalar and exact-item edits all preserve it [taglib-mfmy.5 2d]`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await seedBinaryBarcode(tl);

      const propertyWriter = await tl.open(seed.slice());
      let propertySaved: Uint8Array;
      try {
        propertyWriter.setProperties({ title: ["New"] });
        expect(propertyWriter.save()).toStrictEqual(true);
        propertySaved = propertyWriter.getFileBuffer();
      } finally {
        propertyWriter.dispose();
      }
      const propertyReader = await tl.open(propertySaved);
      try {
        expect(propertyReader.getMP4Item("©nam")).toStrictEqual("New");
        expect(
          hasBinaryBarcode(propertyReader),
          `${backend}: setProperties erased the unedited mapped atom`,
        ).toStrictEqual(true);
      } finally {
        propertyReader.dispose();
      }

      const scalarWriter = await tl.open(seed.slice());
      let scalarSaved: Uint8Array;
      try {
        scalarWriter.tag().setTitle("New");
        expect(scalarWriter.save()).toStrictEqual(true);
        scalarSaved = scalarWriter.getFileBuffer();
      } finally {
        scalarWriter.dispose();
      }
      const scalarReader = await tl.open(scalarSaved);
      try {
        expect(scalarReader.getMP4Item("©nam")).toStrictEqual("New");
        expect(
          hasBinaryBarcode(scalarReader),
          `${backend}: scalar tag write must leave the binary atom alone`,
        ).toStrictEqual(true);
      } finally {
        scalarReader.dispose();
      }

      const exactWriter = await tl.open(seed.slice());
      let exactSaved: Uint8Array;
      try {
        exactWriter.setMP4Item("©nam", "New");
        expect(exactWriter.save()).toStrictEqual(true);
        exactSaved = exactWriter.getFileBuffer();
      } finally {
        exactWriter.dispose();
      }
      const exactReader = await tl.open(exactSaved);
      try {
        expect(exactReader.getMP4Item("©nam")).toStrictEqual("New");
        expect(
          hasBinaryBarcode(exactReader),
          `${backend}: exact-item write must leave the binary atom alone`,
        ).toStrictEqual(true);
      } finally {
        exactReader.dispose();
      }
    });
  }
});
