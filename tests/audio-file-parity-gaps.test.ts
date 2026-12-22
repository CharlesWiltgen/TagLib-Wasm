/**
 * Parity coverage for the two AudioFile methods that had none (taglib-bjfo):
 * `isValid()` and `saveToFile()`. Each test runs the same scenario on both
 * backends inside a single case, so a divergence fails here rather than in
 * per-backend tests that cannot see the other side.
 */

import { afterAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import type { PropertyMap } from "../src/types.ts";
import { FileOperationError } from "../src/errors.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { cleanupTempFiles, createTempFile } from "./test-utils.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

afterAll(cleanupTempFiles);

describe("AudioFile parity: isValid", () => {
  it("reports a loaded fixture valid and rejects calls after dispose on both backends", async () => {
    const fixture = new Uint8Array(await readFile(FIXTURE_PATH.mp3));

    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(fixture.slice());
      try {
        expect(file.isValid(), `${backend}: valid fixture`).toStrictEqual(true);
      } finally {
        file.dispose();
      }
      // Both backends reject calls on a disposed handle. The error class is
      // backend-internal; only the throw is part of the public contract.
      expect(() => file.isValid(), `${backend}: disposed handle`).toThrow();
    }
  });
});

describe("AudioFile parity: saveToFile", () => {
  it("writes path-mode edits to a distinct target and leaves the source intact on both backends", async () => {
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));

    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const srcPath = await createTempFile(".mp3");
      const targetPath = await createTempFile(".mp3");
      await writeFile(srcPath, original);
      try {
        const file = await taglib.open(srcPath);
        try {
          file.tag().setTitle(`Parity ${backend}`);
          await file.saveToFile(targetPath);
        } finally {
          file.dispose();
        }

        const reopened = await taglib.open(
          new Uint8Array(await readFile(targetPath)),
        );
        try {
          expect(
            reopened.tag().title,
            `${backend}: target missing the edit`,
          ).toStrictEqual(`Parity ${backend}`);
        } finally {
          reopened.dispose();
        }

        expect(
          new Uint8Array(await readFile(srcPath)),
          `${backend}: saveToFile(target) mutated the source`,
        ).toStrictEqual(original);
      } finally {
        await rm(srcPath).catch(() => {});
        await rm(targetPath).catch(() => {});
      }
    }
  });

  it("throws FileOperationError when no path is available on both backends", async () => {
    const fixture = new Uint8Array(await readFile(FIXTURE_PATH.mp3));

    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(fixture.slice());
      try {
        await expectRejects(
          () => file.saveToFile(),
          FileOperationError,
          "No file path available",
        );
      } finally {
        file.dispose();
      }
    }
  });
});

// setProperties() takes a partial map: keys it names change, keys it omits are
// left alone, and an empty list removes a key. Emscripten used to replace the
// whole PropertyMap, so the documented `setProperties({ albumArtist })` wiped
// every other text tag. Each expectation is built from a same-backend control
// save, so formats that normalize a property on any save cannot muddy it.
describe("AudioFile parity: setProperties merges a partial map", () => {
  const FORMATS = [
    "mp3",
    "flac",
    "ogg",
    "m4a",
    "wav",
    "opus",
    "wv",
    "tta",
    "wma",
    "mka",
  ] as const;

  async function propertiesAfterSave(
    taglib: TagLib,
    fixture: Uint8Array,
    edit: (file: AudioFile) => void,
  ): Promise<PropertyMap> {
    const file = await taglib.open(fixture.slice());
    edit(file);
    file.save();
    const reopened = await taglib.open(file.getFileBuffer());
    file.dispose();
    const properties = reopened.properties();
    reopened.dispose();
    return properties;
  }

  // A WASI path-mode save-as rebuilds the file on a fresh handle that still
  // holds the removed key; the rebuild has to remove it, not merge around it.
  // Not a basic field; the tag() setters are property edits too, so they reach
  // the rebuild the same way.
  it("a save-as to another path carries a removal on both backends", async () => {
    const fixture = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const source = await createTempFile(".mp3");
      const target = await createTempFile(".mp3");
      await writeFile(source, fixture);
      const file = await taglib.open(source);
      try {
        expect(
          file.properties().copyright,
          `${backend}: precondition`,
        ).toBeDefined();
        file.setProperties({ copyright: [] });
        await file.saveToFile(target);
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(
        new Uint8Array(await readFile(target)),
      );
      const copyright = reopened.properties().copyright;
      reopened.dispose();
      expect(
        copyright,
        `${backend}: the removed copyright came back`,
      ).toBeUndefined();
    }
  });

  // A string was spread into its letters: ["N", "e", "w"] (taglib-mfmy.51).
  it("setProperties takes a string as one value, and refuses what is no text, on both backends", async () => {
    const fixture = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const before = await propertiesAfterSave(taglib, fixture, () => {});
      const edited = await propertiesAfterSave(taglib, fixture, (file) =>
        file.setProperties({ title: "New", artist: ["A", "B"], album: "" }),
      );
      const { album: _removed, ...rest } = before;
      expect(edited, backend).toStrictEqual({
        ...rest,
        title: ["New"],
        artist: ["A", "B"],
      });

      const file = await taglib.open(fixture.slice());
      try {
        for (const value of [5, null, true, { 0: "x" }, [5], ["a", null]]) {
          expectThrows(
            () =>
              file.setProperties({
                artist: "Kept back",
                title: value,
              } as unknown as PropertyMap),
            "INVALID_ARGUMENT",
            '"title"',
          );
        }
        for (const map of ["title", null, ["title"], 5]) {
          expectThrows(
            () => file.setProperties(map as unknown as PropertyMap),
            "INVALID_ARGUMENT",
            "property map",
          );
        }
        expect(file.properties(), `${backend}: nothing applied`).toStrictEqual(
          before,
        );
      } finally {
        file.dispose();
      }
    }
  });

  // removeProperty(key) is setProperty(key, ""), and the contract says an
  // empty value removes. Emscripten wrote it as a value instead: [""] on MP4
  // and Matroska, and the WMA title survived outright.
  for (const format of ["m4a", "wma", "mka", "mp3", "flac"] as const) {
    it(`${format}: removeProperty removes the key on both backends`, async () => {
      const fixture = new Uint8Array(await readFile(FIXTURE_PATH[format]));
      for (const backend of BACKENDS) {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        const control = await propertiesAfterSave(taglib, fixture, () => {});
        expect(
          control.title,
          `${backend}/${format}: precondition`,
        ).toBeDefined();
        const { title: _removed, ...withoutTitle } = control;
        const removed = await propertiesAfterSave(taglib, fixture, (file) =>
          file.removeProperty("title"),
        );
        expect(removed, `${backend}/${format}`).toStrictEqual(withoutTitle);
      }
    });
  }

  for (const format of FORMATS) {
    it(`${format}: omitted keys survive and an empty list removes on both backends`, async () => {
      const fixture = new Uint8Array(await readFile(FIXTURE_PATH[format]));
      for (const backend of BACKENDS) {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        const control = await propertiesAfterSave(taglib, fixture, () => {});
        expect(
          control.title,
          `${backend}/${format}: fixture must carry a title to remove`,
        ).toBeDefined();

        const merged = await propertiesAfterSave(taglib, fixture, (file) =>
          file.setProperties({ albumArtist: ["Merged Artist"] }),
        );
        expect(
          merged,
          `${backend}/${format}: partial map must merge`,
        ).toStrictEqual({
          ...control,
          albumArtist: ["Merged Artist"],
        });

        const { title: _removed, ...withoutTitle } = control;
        const removed = await propertiesAfterSave(taglib, fixture, (file) =>
          file.setProperties({ title: [] }),
        );
        expect(
          removed,
          `${backend}/${format}: [] must remove only that key`,
        ).toStrictEqual(withoutTitle);
      }
    });
  }
});

// `tag()` is the scalar view of the property map. For a multi-value field it
// reads the FIRST value on both backends (taglib-6ubi.14): Emscripten used
// Tag::title(), whose upstream join made [T1, T2] read as "T1 / T2", so the
// scalar read and every write-back built on it diverged from WASI.
// The text setters are typed as strings, but plain JavaScript can pass
// anything: String(undefined) would store the title "undefined".
describe("AudioFile parity: tag() text setters take strings only", () => {
  it("rejects a non-string value without writing on both backends", async () => {
    const fixture = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(fixture.slice());
      try {
        const before = file.tag().title;
        for (const value of [undefined, null, 123, ["a", "b"]]) {
          expectThrows(
            () => file.tag().setTitle(value as unknown as string),
            "INVALID_ARGUMENT",
            "must be a string",
          );
        }
        expect(file.tag().title, `${backend}: title unchanged`).toBe(before);
      } finally {
        file.dispose();
      }
    }
  });
});

describe("AudioFile parity: tag() on multi-value fields", () => {
  const multiTitle = async (taglib: TagLib): Promise<Uint8Array> => {
    const source = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const seed = await taglib.open(source.slice());
    try {
      seed.setProperties({ title: ["T1", "T2"] });
      expect(seed.save()).toStrictEqual(true);
      return seed.getFileBuffer();
    } finally {
      seed.dispose();
    }
  };

  const titleAfterSave = async (
    taglib: TagLib,
    bytes: Uint8Array,
    edit: (file: AudioFile) => void,
  ): Promise<string[] | undefined> => {
    const file = await taglib.open(bytes.slice());
    try {
      edit(file);
      expect(file.save()).toStrictEqual(true);
      const reopened = await taglib.open(file.getFileBuffer().slice());
      try {
        return reopened.properties().title;
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  };

  // Plan slice 2f: tag() reads TagLib's joined value, and writing back the
  // current joined value is an echo, a no-op that keeps every value.
  it("reads a multi-value field as TagLib's joined scalar on both backends", async () => {
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const bytes = await multiTitle(taglib);
      const file = await taglib.open(bytes.slice());
      try {
        expect(
          file.properties().title,
          `${backend}: property map`,
        ).toStrictEqual(["T1", "T2"]);
        expect(file.tag().title, `${backend}: tag()`).toStrictEqual("T1 / T2");
      } finally {
        file.dispose();
      }
    }
  });

  it("writing back the joined scalar keeps every value on both backends", async () => {
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const bytes = await multiTitle(taglib);
      expect(
        await titleAfterSave(taglib, bytes, (file) =>
          file.tag().setTitle(file.tag().title ?? ""),
        ),
        `${backend}: the echo collapsed the field`,
      ).toStrictEqual(["T1", "T2"]);
    }
  });

  it("a different scalar or a property write replaces the field on both backends", async () => {
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const bytes = await multiTitle(taglib);
      expect(
        await titleAfterSave(taglib, bytes, (file) =>
          file.tag().setTitle("T1"),
        ),
        `${backend}: scalar write`,
      ).toStrictEqual(["T1"]);
      expect(
        await titleAfterSave(taglib, bytes, (file) =>
          file.setProperties({ title: ["T1"] }),
        ),
        `${backend}: property-map write`,
      ).toStrictEqual(["T1"]);
    }
  });
});
