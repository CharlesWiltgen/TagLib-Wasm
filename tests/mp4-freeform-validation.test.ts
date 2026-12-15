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
    it(`[${backend}] documents the stale mixed-case twin and the exact-item route`, async () => {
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
          `${backend}: the existing mixed-case atom did not win`,
        ).toStrictEqual(["OLD"]);
        expect(bytesContain(propertyWritten, "iTunNORM")).toStrictEqual(true);
        expect(bytesContain(propertyWritten, "ITUNNORM")).toStrictEqual(true);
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
          `${backend}: removeProperty must not remove the mixed-case atom`,
        ).toStrictEqual(["OLD"]);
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
