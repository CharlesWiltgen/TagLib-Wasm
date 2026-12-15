/**
 * The persistence boundary: a full handle saves its live object (detaching a
 * path-backed WASI handle into private bytes first); a partial handle re-reads
 * the complete source and replays its recorded edits onto a fresh full handle.
 */
import { afterAll, describe, expect, it } from "vite-plus/test";
import { link, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TagLib } from "../src/taglib.ts";
import { FileOperationError } from "../src/errors.ts";
import {
  _resetPlatformIO,
  _setPlatformIOForTesting,
  getPlatformIO,
} from "../src/runtime/platform-io.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { cleanupTempFiles, createTempFile } from "./test-utils.ts";

const MP3 = join(process.cwd(), "tests/test-files/mp3/kiss-snippet.mp3");
const FLAC = join(process.cwd(), "tests/test-files/flac/kiss-snippet.flac");

/** Small windows force a partial load even on the small fixtures. */
const SMALL_WINDOWS = {
  partial: true,
  maxHeaderSize: 4096,
  maxFooterSize: 1024,
} as const;

afterAll(cleanupTempFiles);

async function mediaSha(backend: "wasi" | "emscripten", path: string) {
  const tl = await TagLib.initialize({ forceWasmType: backend });
  const file = await tl.open(new Uint8Array(await readFile(path)), {
    partial: false,
  });
  try {
    return (await file.mediaChecksum()).hex;
  } finally {
    file.dispose();
  }
}

async function titleAt(path: string): Promise<string | undefined> {
  const tl = await TagLib.initialize({ forceWasmType: "wasi" });
  const file = await tl.open(new Uint8Array(await readFile(path)));
  try {
    return file.tag().title;
  } finally {
    file.dispose();
  }
}

describe("full save-as", () => {
  it("[wasi] settles the live handle to the saved bytes", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const src = await createTempFile(".mp3");
    const dst = await createTempFile(".mp3");
    await writeFile(src, new Uint8Array(await readFile(MP3)));
    try {
      const file = await wasi.open(src); // path mode
      file.tag().setTitle("Settled Title");
      await file.saveToFile(dst);
      // The handle must describe the file it just produced, not the untouched
      // source's bytes (which is what a path-mode read would return).
      const fromHandle = file.getFileBuffer();
      file.dispose();
      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      const reopened = await tl.open(fromHandle);
      const title = reopened.tag().title;
      reopened.dispose();
      expect(title).toStrictEqual("Settled Title");
    } finally {
      await rm(src).catch(() => {});
      await rm(dst).catch(() => {});
    }
  });

  it("[wasi] save() after a save-as publishes the private image to the source", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const src = await createTempFile(".mp3");
    const dst = await createTempFile(".mp3");
    await writeFile(src, new Uint8Array(await readFile(MP3)));
    try {
      const file = await wasi.open(src);
      file.tag().setTitle("one");
      await file.saveToFile(dst);
      file.tag().setTitle("two");
      expect(file.save()).toStrictEqual(true);
      file.dispose();

      expect(await titleAt(src)).toStrictEqual("two");
      expect(await titleAt(dst)).toStrictEqual("one");
    } finally {
      await rm(src).catch(() => {});
      await rm(dst).catch(() => {});
    }
  });

  it("[wasi] treats a hard link to the source as the same file", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const src = await createTempFile(".mp3");
    const alias = `${src}.alias.mp3`;
    await writeFile(src, new Uint8Array(await readFile(MP3)));
    await link(src, alias);
    try {
      const before = (await stat(src)).ino;
      const file = await wasi.open(src);
      file.tag().setTitle("through the link");
      await file.saveToFile(alias);
      file.dispose();
      // Saving "as" the alias is saving the source: one inode, one edit.
      expect((await stat(src)).ino).toStrictEqual(before);
      expect((await stat(alias)).ino).toStrictEqual(before);
      expect(await titleAt(src)).toStrictEqual("through the link");
    } finally {
      await rm(alias).catch(() => {});
      await rm(src).catch(() => {});
    }
  });

  it("[wasi] writes a missing destination (different from the source)", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const src = await createTempFile(".mp3");
    const dst = `${src}.missing.mp3`;
    await writeFile(src, new Uint8Array(await readFile(MP3)));
    try {
      const file = await wasi.open(src);
      file.tag().setTitle("created");
      await file.saveToFile(dst);
      file.dispose();
      expect(await titleAt(dst)).toStrictEqual("created");
      expect(await titleAt(src)).toStrictEqual("Kiss");
    } finally {
      await rm(dst).catch(() => {});
      await rm(src).catch(() => {});
    }
  });
});

describe("partial handles", () => {
  for (const backend of ["emscripten", "wasi"] as const) {
    it(`[${backend}] saves to a different destination and leaves the source untouched`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const content = new Uint8Array(await readFile(MP3));
      const source = content.slice();
      const file = await tl.open(new File([content], "src.mp3"), SMALL_WINDOWS);
      const dst = await createTempFile(".mp3");
      try {
        // Partial engaged: the spliced image must never escape as the file.
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        file.tag().setTitle("save as allowed");
        await file.saveToFile(dst);
        expect(await titleAt(dst)).toStrictEqual("save as allowed");
      } finally {
        file.dispose();
        await rm(dst).catch(() => {});
      }
      // The complete source is re-read for the diff; its bytes never change.
      expect(content).toStrictEqual(source);
    });
  }

  it("[emscripten] saves in place and keeps the audio payload (MP3)", async () => {
    const emsc = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    await writeFile(path, new Uint8Array(await readFile(MP3)));
    try {
      const before = await mediaSha("wasi", path);
      const file = await emsc.open(path, SMALL_WINDOWS);
      file.tag().setTitle("in place");
      await file.saveToFile();
      file.dispose();
      expect(await titleAt(path)).toStrictEqual("in place");
      expect(await mediaSha("wasi", path)).toStrictEqual(before);
    } finally {
      await rm(path).catch(() => {});
    }
  });

  it("[emscripten] saves in place and keeps the audio payload (FLAC)", async () => {
    const emsc = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".flac");
    await writeFile(path, new Uint8Array(await readFile(FLAC)));
    try {
      const before = await mediaSha("wasi", path);
      const file = await emsc.open(path, SMALL_WINDOWS);
      file.tag().setTitle("flac in place");
      await file.saveToFile();
      file.dispose();
      expect(await titleAt(path)).toStrictEqual("flac in place");
      expect(await mediaSha("wasi", path)).toStrictEqual(before);
    } finally {
      await rm(path).catch(() => {});
    }
  });

  it("[emscripten] a second in-place save rebases onto the published layout", async () => {
    const emsc = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    await writeFile(path, new Uint8Array(await readFile(MP3)));
    try {
      const before = await mediaSha("wasi", path);
      const file = await emsc.open(path, SMALL_WINDOWS);
      file.tag().setTitle("first");
      await file.saveToFile();
      file.tag().setTitle("second");
      await file.saveToFile();
      file.dispose();
      expect(await titleAt(path)).toStrictEqual("second");
      expect(await mediaSha("wasi", path)).toStrictEqual(before);
    } finally {
      await rm(path).catch(() => {});
    }
  });

  it("[emscripten] a removal after an in-place partial save stays removed", async () => {
    const emsc = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    await writeFile(path, new Uint8Array(await readFile(MP3)));
    try {
      const file = await emsc.open(path, SMALL_WINDOWS);
      file.setProperties({ mood: ["Transient"] });
      await file.saveToFile();
      file.setProperties({ mood: [] });
      await file.saveToFile();
      file.dispose();

      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      const reopened = await tl.open(new Uint8Array(await readFile(path)));
      const mood = reopened.properties().mood;
      reopened.dispose();
      expect(mood).toBeUndefined();
    } finally {
      await rm(path).catch(() => {});
    }
  });

  it("[emscripten] writes through a hard link on an in-place partial save", async () => {
    const emsc = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    const alias = `${path}.alias.mp3`;
    await writeFile(path, new Uint8Array(await readFile(MP3)));
    await link(path, alias);
    const before = await mediaSha("wasi", path);
    try {
      const ino = (await stat(path)).ino;
      const file = await emsc.open(path, SMALL_WINDOWS);
      expectThrows(
        () => file.getFileBuffer(),
        FileOperationError,
        "partially loaded",
      );
      file.tag().setTitle("hard link write");
      await file.saveToFile();
      file.dispose();
      // The shared inode is written through (non-atomic): both names see the
      // edit and the audio payload is unchanged.
      expect((await stat(path)).ino).toStrictEqual(ino);
      expect((await stat(alias)).ino).toStrictEqual(ino);
      expect(await titleAt(path)).toStrictEqual("hard link write");
      expect(await titleAt(alias)).toStrictEqual("hard link write");
      expect(await mediaSha("wasi", path)).toStrictEqual(before);
    } finally {
      await rm(alias).catch(() => {});
      await rm(path).catch(() => {});
    }
  });

  it("[emscripten] aborts when an already-linked destination gains another hard link during a partial save", async () => {
    const emsc = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    const alias = `${path}.alias.mp3`;
    const extra = `${path}.extra.mp3`;
    const original = new Uint8Array(await readFile(MP3));
    await writeFile(path, original);
    await link(path, alias);
    const real = getPlatformIO();
    let linked = false;
    try {
      _setPlatformIOForTesting({
        ...real,
        async readFile(p, expected) {
          const data = await real.readFile(p, expected);
          if (!linked) {
            linked = true;
            await link(path, extra);
          }
          return data;
        },
      });
      const file = await emsc.open(path, SMALL_WINDOWS);
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        file.tag().setTitle("Third Link Mid Save");
        await expectRejects(
          () => file.saveToFile(),
          FileOperationError,
          "hard link",
        );
      } finally {
        file.dispose();
      }
      expect(linked).toStrictEqual(true);
      expect(new Uint8Array(await readFile(path))).toStrictEqual(original);
      expect(new Uint8Array(await readFile(alias))).toStrictEqual(original);
      expect(new Uint8Array(await readFile(extra))).toStrictEqual(original);
    } finally {
      _resetPlatformIO();
      await rm(extra).catch(() => {});
      await rm(alias).catch(() => {});
      await rm(path).catch(() => {});
    }
  });

  it("[emscripten] aborts when the destination gains a hard link during a partial save", async () => {
    const emsc = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    const alias = `${path}.alias.mp3`;
    const original = new Uint8Array(await readFile(MP3));
    await writeFile(path, original);
    const real = getPlatformIO();
    let linked = false;
    try {
      _setPlatformIOForTesting({
        ...real,
        async readFile(p, expected) {
          const data = await real.readFile(p, expected);
          if (!linked) {
            linked = true;
            await link(path, alias);
          }
          return data;
        },
      });
      const file = await emsc.open(path, SMALL_WINDOWS);
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        file.tag().setTitle("Hard Link Mid Save");
        await expectRejects(
          () => file.saveToFile(),
          FileOperationError,
          "hard link",
        );
      } finally {
        file.dispose();
      }
      expect(linked).toStrictEqual(true);
      expect(new Uint8Array(await readFile(path))).toStrictEqual(original);
    } finally {
      _resetPlatformIO();
      await rm(alias).catch(() => {});
      await rm(path).catch(() => {});
    }
  });

  it("[emscripten] refuses a source that changed since it was opened", async () => {
    const emsc = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    await writeFile(path, new Uint8Array(await readFile(MP3)));
    const replacement = new Uint8Array(await readFile(FLAC));
    try {
      const file = await emsc.open(path, SMALL_WINDOWS);
      file.tag().setTitle("stale");
      await writeFile(path, replacement);
      await expectRejects(
        () => file.saveToFile(),
        FileOperationError,
        "changed since it was opened",
      );
      file.dispose();
      // The replacement is untouched: no loaded region was grafted onto it.
      expect(new Uint8Array(await readFile(path))).toStrictEqual(replacement);
    } finally {
      await rm(path).catch(() => {});
    }
  });
});
