import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { TagLib } from "../src/taglib.ts";
import { FileOperationError } from "../src/errors.ts";
import type { FileHandle, RawLyrics } from "../src/wasm.ts";
import type { UnsyncedLyrics } from "../src/constants/complex-properties.ts";
import { mergeTagUpdates } from "../src/utils/tag-mapping.ts";
import { clearTags } from "../src/simple/tag-operations.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import {
  cleanupTempFiles,
  createTempFile,
  TEST_PICTURES,
} from "./test-utils.ts";

let taglib: TagLib;

beforeAll(async () => {
  taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
});

afterAll(cleanupTempFiles);

describe("AudioFileImpl.save()", () => {
  it("should throw FileOperationError on partially-loaded file", async () => {
    const file = await taglib.open(FIXTURE_PATH.mp3, {
      partial: true,
      maxHeaderSize: 4096,
      maxFooterSize: 1024,
    });
    try {
      expectThrows(
        () => file.save(),
        FileOperationError,
        "Cannot save partially loaded file",
      );
    } finally {
      file.dispose();
    }
  });

  it("should save successfully on fully-loaded file", async () => {
    const buffer = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const file = await taglib.open(new Uint8Array(buffer));
    try {
      expect(file.save()).toStrictEqual(true);
    } finally {
      file.dispose();
    }
  });
});

describe("repeated save() (taglib-acyi)", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    it(`[${backend}] saves twice without corrupting an MP4 file`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        file.tag().setTitle("Double Save");
        expect(file.save()).toStrictEqual(true);
        const first = new Uint8Array(file.getFileBuffer());

        expect(file.save()).toStrictEqual(true);
        const second = new Uint8Array(file.getFileBuffer());
        // The defect appended a `free` padding atom (and grew the moov), so
        // the second buffer got longer and stopped parsing.
        expect(
          second.length,
          "the second save must not append padding",
        ).toStrictEqual(first.length);

        const reopened = await tl.open(second);
        try {
          expect(reopened.tag().title).toStrictEqual("Double Save");
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a post-save edit is saved onto a coherent file`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        file.tag().setTitle("First Save");
        file.save();
        file.tag().setAlbum("Second Save Album");
        file.save();

        const reopened = await tl.open(file.getFileBuffer());
        try {
          expect(reopened.tag().title).toStrictEqual("First Save");
          expect(reopened.tag().album).toStrictEqual("Second Save Album");
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    });
  }
});

describe("rendered-representation settlement", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    it(`[${backend}] MOD title truncation is reflected by the live handle after save`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open({
        name: "fixture.mod",
        data: new Uint8Array(await readFile("lib/taglib/tests/data/test.mod")),
      });
      const longTitle = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      let afterSave: string | undefined;
      let saved: Uint8Array;
      try {
        file.tag().setTitle(longTitle);
        expect(file.save()).toStrictEqual(true);
        afterSave = file.tag().title;
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open({ name: "fixture.mod", data: saved });
      try {
        const rendered = reopened.tag().title;
        expect(rendered, `${backend}: rendered 20-byte title`).toStrictEqual(
          longTitle.slice(0, 20),
        );
        expect(
          afterSave,
          `${backend}: handle reports the rendered representation`,
        ).toStrictEqual(rendered);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] a retained tag() facade reads the rendered representation after save`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open({
        name: "fixture.mod",
        data: new Uint8Array(await readFile("lib/taglib/tests/data/test.mod")),
      });
      const longTitle = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      const retained = file.tag();
      try {
        retained.setTitle(longTitle);
        expect(file.save()).toStrictEqual(true);
        expect(
          retained.title,
          `${backend}: retained facade reports the rendered title`,
        ).toStrictEqual(longTitle.slice(0, 20));
      } finally {
        file.dispose();
      }
    });
  }
});

describe("AudioFileImpl.getFileBuffer()", () => {
  it("should return valid buffer after opening a file", async () => {
    const originalBuffer = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const file = await taglib.open(new Uint8Array(originalBuffer));
    try {
      const fileBuffer = file.getFileBuffer();
      expect(fileBuffer).toBeInstanceOf(Uint8Array);
      expect(fileBuffer.length > 0).toBeTruthy();
    } finally {
      file.dispose();
    }
  });

  it("should return modified buffer after tag changes", async () => {
    const originalBuffer = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const file = await taglib.open(new Uint8Array(originalBuffer));
    try {
      const tag = file.tag();
      tag.setTitle("New Title");
      file.save();
      const modifiedBuffer = file.getFileBuffer();
      expect(modifiedBuffer).toBeInstanceOf(Uint8Array);
      expect(modifiedBuffer.length > 0).toBeTruthy();
    } finally {
      file.dispose();
    }
  });

  // Regression: taglib-0sv — WASI path-mode swallowed disk-read failures
  // (ENOENT after the source vanished) into an EMPTY buffer, which docs tell
  // consumers to write back to disk — truncating their file. Read failures
  // must throw; Emscripten holds the bytes in memory, so deletion of the
  // source is irrelevant there. Same scenario on both backends (parity).
  it("surfaces disk-read failures instead of returning an empty buffer (taglib-0sv)", async () => {
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const srcPath = await createTempFile(".mp3");
      try {
        await writeFile(srcPath, original);
        const file = await tl.open(srcPath);
        try {
          await rm(srcPath); // source vanishes after open
          if (backend === "wasi") {
            expectThrows(
              () => file.getFileBuffer(),
              FileOperationError,
              srcPath,
            );
          } else {
            const buf = file.getFileBuffer();
            expect(
              buf.length > 0,
              "emscripten must serve in-memory bytes",
            ).toBeTruthy();
          }
        } finally {
          file.dispose();
        }
      } finally {
        await rm(srcPath).catch(() => {});
      }
    }
  });

  // Regression: taglib-a6c — pathModeBuffer cached pre-save bytes forever, so
  // calling getFileBuffer() before save() made every post-save call return the
  // STALE pre-save file on WASI path-mode. Consumers writing that buffer back
  // to disk silently reverted their just-saved edits. Emscripten serves live
  // in-memory bytes; both backends must reflect the edit after save().
  it("returns post-save bytes when getFileBuffer() was called before save() (taglib-a6c)", async () => {
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const srcPath = await createTempFile(".mp3");
      try {
        await writeFile(srcPath, original);
        const file = await tl.open(srcPath);
        try {
          file.getFileBuffer(); // primes the path-mode cache pre-save
          file.tag().setTitle("A6C Fresh Title");
          file.save();
          const after = new Uint8Array(file.getFileBuffer());
          const reopened = await tl.open(after);
          try {
            expect(
              reopened.tag().title,
              `${backend}: post-save getFileBuffer() returned stale bytes`,
            ).toStrictEqual("A6C Fresh Title");
          } finally {
            reopened.dispose();
          }
        } finally {
          file.dispose();
        }
      } finally {
        await rm(srcPath).catch(() => {});
      }
    }
  });
});

describe("AudioFileImpl.saveToFile()", () => {
  it("should throw FileOperationError when no path is available", async () => {
    const buffer = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const file = await taglib.open(new Uint8Array(buffer));
    try {
      await expectRejects(
        () => file.saveToFile(),
        FileOperationError,
        "No file path available",
      );
    } finally {
      file.dispose();
    }
  });

  it("should save partially-loaded file to disk", async () => {
    const file = await taglib.open(FIXTURE_PATH.mp3, {
      partial: true,
      maxHeaderSize: 4096,
      maxFooterSize: 1024,
    });

    const tmpPath = await createTempFile(".mp3");
    try {
      const tag = file.tag();
      tag.setTitle("Partial Save Test");
      await file.saveToFile(tmpPath);

      const saved = new Uint8Array(await readFile(tmpPath));
      expect(saved.length > 0).toBeTruthy();
    } finally {
      file.dispose();
      await rm(tmpPath).catch(() => {});
    }
  });

  it("should save partially-loaded file to disk in place", async () => {
    // A partial handle can only be published over its own source: any other
    // destination needs the middle bytes it deliberately never loaded.
    const tmpPath = await createTempFile(".mp3");
    await writeFile(tmpPath, new Uint8Array(await readFile(FIXTURE_PATH.mp3)));
    const file = await taglib.open(tmpPath, {
      partial: true,
      maxHeaderSize: 4096,
      maxFooterSize: 1024,
    });
    try {
      file.tag().setTitle("Partial Save Test");
      await file.saveToFile();
    } finally {
      file.dispose();
    }
    try {
      const reopened = await taglib.open(
        new Uint8Array(await readFile(tmpPath)),
      );
      const title = reopened.tag().title;
      reopened.dispose();
      expect(title).toStrictEqual("Partial Save Test");
    } finally {
      await rm(tmpPath).catch(() => {});
    }
  });

  // Regression: taglib-cd0 — on WASI, saveToFile(target) for a path-opened file
  // wrote in-place to the SOURCE and ignored the target (silent data corruption).
  it("[wasi] saveToFile(target) writes to target and leaves source intact (taglib-cd0)", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const srcPath = await createTempFile(".mp3");
    const targetPath = await createTempFile(".mp3");
    await writeFile(srcPath, original);
    try {
      const file = await wasi.open(srcPath); // WASI path-mode
      file.tag().setTitle("CD0 Target Test");
      await file.saveToFile(targetPath);
      file.dispose();

      const reopened = await wasi.open(
        new Uint8Array(await readFile(targetPath)),
      );
      try {
        expect(reopened.tag().title, "target missing edit").toStrictEqual(
          "CD0 Target Test",
        );
      } finally {
        reopened.dispose();
      }

      const srcAfter = new Uint8Array(await readFile(srcPath));
      expect(srcAfter.length, "source size changed").toStrictEqual(
        original.length,
      );
      expect(
        srcAfter.every((b, i) => b === original[i]),
        "source file was mutated by saveToFile(target)",
      ).toBeTruthy();
    } finally {
      await rm(srcPath).catch(() => {});
      await rm(targetPath).catch(() => {});
    }
  });

  // Regression: taglib-gq9 — WASI silently dropped lyrics on write (TagLib has
  // no LYRICS *complex* property; lyrics must ride the text "LYRICS" PropertyMap
  // key, as Emscripten already does). They now round-trip text-only and
  // IDENTICALLY on both backends; description/language are not representable via
  // the PropertyMap API. getLyrics/setLyrics live on the handle, not the public
  // AudioFile, so reach them via a cast.
  it("lyrics round-trip text-only and identically across backends (taglib-gq9)", async () => {
    const input: RawLyrics[] = [
      { text: "Hello\nWorld", description: "Chorus", language: "eng" },
    ];
    const expected: RawLyrics[] = [
      { text: "Hello\nWorld", description: "", language: "" },
    ];
    const got: Record<string, RawLyrics[]> = {};
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      (file as unknown as { handle: FileHandle }).handle.setLyrics(input);
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      const reopened = await tl.open(buf);
      got[backend] = (
        reopened as unknown as { handle: FileHandle }
      ).handle.getLyrics();
      reopened.dispose();
    }
    expect(got.wasi).toStrictEqual(expected);
    expect(got.emscripten).toStrictEqual(expected);
  });

  // Regression: the Task 4 MP4 lyric filter must not apply to other formats.
  // Emscripten used to keep empty lyric entries in the live read on MP3/FLAC
  // (WASI still does); filtering them out there changed the read surface.
  it("keeps empty lyric texts in the live read on non-MP4 files", async () => {
    const got: Record<string, string[]> = {};
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      const handle = (file as unknown as { handle: FileHandle }).handle;
      handle.setLyrics([
        { text: "a", description: "", language: "" },
        { text: "", description: "", language: "" },
      ]);
      got[backend] = handle.getLyrics().map((lyric) => lyric.text);
      file.dispose();
    }
    expect(got).toStrictEqual({ wasi: ["a", ""], emscripten: ["a", ""] });
  });

  // Regression: taglib-eyp — lyrics are a structured field surfaced through the
  // public get/setLyrics() accessor (like pictures/ratings/chapters), NOT the
  // generic text properties() map. WASI hid the key; Emscripten leaked it. After
  // the fix, properties() excludes lyrics on BOTH backends and get/setLyrics()
  // is the single, identical retrieval path. (text-only per taglib-gq9).
  it("exposes lyrics via public get/setLyrics() identically on both backends, hidden from properties() (taglib-eyp)", async () => {
    const input: UnsyncedLyrics[] = [{ text: "Verse one" }];
    const got: Record<string, UnsyncedLyrics[]> = {};
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      file.setLyrics(input); // public accessor — no handle cast
      file.save();
      const reopened = await tl.open(file.getFileBuffer());
      file.dispose();

      got[backend] = reopened.getLyrics();
      expect(
        reopened.properties()["lyrics"],
        `${backend}: properties() must not expose lyrics`,
      ).toStrictEqual(undefined);
      reopened.dispose();
    }
    // Retrievable the SAME WAY and with the SAME result on both backends.
    expect(got.wasi).toStrictEqual([{ text: "Verse one" }]);
    expect(got.emscripten).toStrictEqual(got.wasi);
  });

  // `setLyrics([])` is a clear, not an omitted key. Emscripten rebuilt the
  // whole PropertyMap and handed it to a delta primitive where an absent key
  // means "unchanged", so the lyrics survived the clear.
  it("setLyrics([]) clears existing lyrics on both backends", async () => {
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seedFile = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      seedFile.setLyrics([{ text: "old lyric" }]);
      expect(seedFile.save()).toStrictEqual(true);
      const seeded = seedFile.getFileBuffer();
      seedFile.dispose();

      const file = await tl.open(seeded);
      file.setLyrics([]);
      expect(file.save()).toStrictEqual(true);
      const cleared = file.getFileBuffer();
      file.dispose();

      const reopened = await tl.open(cleared);
      try {
        expect(
          reopened.getLyrics(),
          `${backend}: the clear must remove the lyrics`,
        ).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    }
  });

  // Regression GUARD: taglib-eyp — applyTags/updateFile do a text-only
  // read-modify-write (setProperties({ ...properties(), ...new })), and
  // properties() hides lyrics, so the write must leave the existing lyrics
  // frame alone. Lyrics must survive a text-only edit on BOTH backends.
  it("preserves lyrics across an applyTags-style text edit on both backends (taglib-eyp)", async () => {
    const input: UnsyncedLyrics[] = [{ text: "Keep me" }];
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      seed.setLyrics(input);
      seed.save();
      const withLyrics = seed.getFileBuffer();
      seed.dispose();

      const file = await tl.open(withLyrics);
      mergeTagUpdates(file, { title: "Edited Title" }); // the read-modify-write
      file.save();
      const edited = file.getFileBuffer();
      file.dispose();

      const reopened = await tl.open(edited);
      const lyrics = reopened.getLyrics();
      const title = reopened.tag().title;
      reopened.dispose();

      expect(
        lyrics,
        `${backend}: lyrics must survive a text-only tag edit`,
      ).toStrictEqual(input);
      expect(title, `${backend}: the tag edit must still apply`).toStrictEqual(
        "Edited Title",
      );
    }
  });

  // Regression: taglib-7eh — clearTags() must remove lyrics. Because lyrics are
  // owned by get/setLyrics() (and setProperties now preserves them, taglib-eyp),
  // clearTags's setProperties({}) alone leaves them; it must clear them
  // explicitly. Verified for lyrics written by EITHER backend.
  it("clearTags() removes lyrics written by either backend (taglib-7eh)", async () => {
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      seed.setLyrics([{ text: "remove me" }]);
      seed.save();
      const withLyrics = seed.getFileBuffer();
      seed.dispose();

      const cleared = await clearTags(withLyrics);

      const reopened = await tl.open(cleared);
      const lyrics = reopened.getLyrics();
      reopened.dispose();

      expect(
        lyrics,
        `${backend}: clearTags() must remove lyrics`,
      ).toStrictEqual([]);
    }
  });

  // Regression: taglib-nc5 — clearTags() is documented to remove ALL metadata,
  // but historically relied on setProperties({}), which is a wholesale REPLACE
  // on Emscripten (left ratings/chapters) yet a MERGE on WASI (an empty map is a
  // no-op, so it cleared essentially nothing). Seed every field FIRST, then
  // assert a full strip on BOTH backends — the prior "clear all string fields"
  // test passed only because the fixture had no values to begin with.
  it("clearTags() strips text, numeric, and structured metadata on both backends (taglib-nc5)", async () => {
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      seed
        .tag()
        .setTitle("Title")
        .setArtist("Artist")
        .setAlbum("Album")
        .setComment("Comment")
        .setGenre("Genre")
        .setYear(1999)
        .setTrack(7);
      seed.setProperty("ALBUMARTIST", "Various Artists");
      seed.setLyrics([{ text: "lyric" }]);
      seed.setRatings([{ rating: 0.8 }]);
      seed.setChapters([{ startTimeMs: 0, title: "Intro" }]);
      seed.addPicture(TEST_PICTURES.frontCover);
      seed.save();
      const seeded = seed.getFileBuffer();
      seed.dispose();

      const cleared = await clearTags(seeded);

      const f = await tl.open(cleared);
      const result = {
        properties: f.properties(),
        title: f.tag().title,
        year: f.tag().year,
        track: f.tag().track,
        lyrics: f.getLyrics(),
        ratings: f.getRatings(),
        chapters: f.getChapters(),
        pictures: f.getPictures(),
      };
      f.dispose();

      expect(
        result,
        `${backend}: clearTags() must strip every metadata field`,
      ).toStrictEqual({
        properties: {},
        title: "",
        year: 0,
        track: 0,
        lyrics: [],
        ratings: [],
        chapters: [],
        pictures: [],
      });
    }
  });

  // Regression: taglib-nc5 — the BWF structured chunks (bext + iXML) are not part
  // of the text PropertyMap, so clearTags must clear them via their accessors.
  it("clearTags() strips bext and iXML chunks on both backends (taglib-nc5)", async () => {
    for (const backend of ["wasi", "emscripten"] as const) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.wav)),
      );
      seed.setProperty("TITLE", "Title");
      seed.setBextData(new Uint8Array(602).fill(7));
      seed.setIxml("<BWFXML><TEST>1</TEST></BWFXML>");
      seed.save();
      const seeded = seed.getFileBuffer();
      seed.dispose();

      const cleared = await clearTags(seeded);

      const f = await tl.open(cleared);
      const result = {
        title: f.tag().title,
        bext: f.getBextData(),
        ixml: f.getIxml(),
      };
      f.dispose();

      expect(
        result,
        `${backend}: clearTags() must strip bext + iXML on WAV`,
      ).toStrictEqual({ title: "", bext: undefined, ixml: undefined });
    }
  });

  // A WASI save-as saves the same live object into private bytes, so lyrics
  // ride the ordinary LYRICS property.
  it("[wasi] lyrics survive a save-as (taglib-gq9)", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const srcPath = await createTempFile(".mp3");
    const out = await createTempFile(".mp3");
    await writeFile(srcPath, new Uint8Array(await readFile(FIXTURE_PATH.mp3)));
    const expected: RawLyrics[] = [
      { text: "Reconstructed", description: "", language: "" },
    ];
    try {
      const file = await wasi.open(srcPath); // WASI path-mode
      (file as unknown as { handle: FileHandle }).handle.setLyrics(expected);
      await file.saveToFile(out); // save-as: detach + same live save
      file.dispose();

      const reopened = await wasi.open(new Uint8Array(await readFile(out)));
      const got = (
        reopened as unknown as { handle: FileHandle }
      ).handle.getLyrics();
      reopened.dispose();
      expect(got).toStrictEqual(expected);
    } finally {
      await rm(srcPath).catch(() => {});
      await rm(out).catch(() => {});
    }
  });

  // A full-load (complete) source must propagate an explicit clear, unlike a
  // partial source where an empty field may just be unread.
  it("[wasi] save-as honors an explicit clear of chapters (complete source)", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const srcPath = await createTempFile(".mp3");
    const withChapters = await createTempFile(".mp3");
    const out = await createTempFile(".mp3");
    await writeFile(srcPath, new Uint8Array(await readFile(FIXTURE_PATH.mp3)));
    try {
      const seed = await wasi.open(srcPath);
      seed.setChapters([{ startTimeMs: 0, title: "Ch1" }]);
      await seed.saveToFile(withChapters);
      seed.dispose();

      const f = await wasi.open(withChapters);
      expect(
        f.getChapters().length,
        "precondition: chapters present",
      ).toStrictEqual(1);
      f.setChapters([]); // explicit clear
      await f.saveToFile(out);
      f.dispose();

      const g = await wasi.open(new Uint8Array(await readFile(out)));
      const remaining = g.getChapters().length;
      g.dispose();
      expect(
        remaining,
        "explicit chapter clear not honored on save-as",
      ).toStrictEqual(0);
    } finally {
      await rm(srcPath).catch(() => {});
      await rm(withChapters).catch(() => {});
      await rm(out).catch(() => {});
    }
  });

  // Regression: the save-as must preserve the user's MP4 chapter style rather
  // than silently downgrading nero/both to quicktime.
  it("[wasi] save-as preserves MP4 chapters and their nero style", async () => {
    const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    const srcPath = await createTempFile(".m4a");
    const out = await createTempFile(".m4a");
    await writeFile(srcPath, new Uint8Array(await readFile(FIXTURE_PATH.m4a)));
    try {
      const file = await wasi.open(srcPath); // WASI path-mode
      file.setChapters([{ startTimeMs: 0, title: "Intro" }], {
        mp4ChapterStyle: "nero",
      });
      await file.saveToFile(out); // save-as: detach + same live save
      file.dispose();

      const g = await wasi.open(new Uint8Array(await readFile(out)));
      const chapters = g.getChapters();
      g.dispose();
      expect(chapters.length, "MP4 chapters lost on save-as").toStrictEqual(1);
      expect(chapters[0].title).toStrictEqual("Intro");
      expect(
        chapters[0].source,
        "nero style downgraded on save-as",
      ).toStrictEqual("nero");
    } finally {
      await rm(srcPath).catch(() => {});
      await rm(out).catch(() => {});
    }
  });

  it("should save fully-loaded file to disk with roundtrip verification", async () => {
    const file = await taglib.open(FIXTURE_PATH.flac);

    const tmpPath = await createTempFile(".flac");
    try {
      const tag = file.tag();
      tag.setArtist("Save Test Artist");
      await file.saveToFile(tmpPath);

      const verifyFile = await taglib.open(tmpPath);
      try {
        expect(verifyFile.tag().artist).toStrictEqual("Save Test Artist");
      } finally {
        verifyFile.dispose();
      }
    } finally {
      file.dispose();
      await rm(tmpPath).catch(() => {});
    }
  });
});

// Parity: taglib-0iq — the Emscripten full-load saveToFile path (open a full
// buffer -> edit -> saveToFile(target)) had no dedicated test; only partial-load
// saves and the WASI path-mode "save as" were covered.
// Main's atom-edit-log cases checked that a save-as never consumed the edit;
// on the live object the edit must simply reach every later saveToFile().
describe("an edit reaches every later saveToFile()", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    for (const via of ["buffer", "path"] as const) {
      it(`[${backend}] ${via}: two saveToFile() calls both carry one edit`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const source = await createTempFile(".mp3");
        const first = await createTempFile(".mp3");
        const second = await createTempFile(".mp3");
        try {
          const bytes = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
          await writeFile(source, bytes);
          const file = await tl.open(via === "path" ? source : bytes);
          try {
            file.tag().setTitle("Saved Twice");
            await file.saveToFile(first);
            await file.saveToFile(second);
          } finally {
            file.dispose();
          }
          for (const target of [first, second]) {
            const reopened = await tl.open(
              new Uint8Array(await readFile(target)),
            );
            try {
              expect(
                reopened.tag().title,
                `${backend}: ${target}`,
              ).toStrictEqual("Saved Twice");
            } finally {
              reopened.dispose();
            }
          }
        } finally {
          for (const path of [source, first, second]) {
            await rm(path).catch(() => {});
          }
        }
      });
    }
  }
});

describe("AudioFileImpl.saveToFile() full-load (taglib-0iq)", () => {
  it("[emscripten] writes a full-load edit to the target path", async () => {
    const emsc = await TagLib.initialize({ forceWasmType: "emscripten" });
    const out = await createTempFile(".mp3");
    try {
      // Plain buffer open (no { partial: true }) => full load.
      const file = await emsc.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      file.tag().setTitle("Full Load Save");
      await file.saveToFile(out);
      file.dispose();

      const reopened = await emsc.open(new Uint8Array(await readFile(out)));
      const title = reopened.tag().title;
      reopened.dispose();
      expect(title).toStrictEqual("Full Load Save");
    } finally {
      await rm(out).catch(() => {});
    }
  });
});

// WASI's save re-applied every structured channel from its read snapshot, which
// cannot represent everything a file holds (picture dimensions, CHAP sub-frames,
// a Nero chpl atom, a 0-100 Xiph rating), so a title-only edit rewrote them
// lossily. Emscripten writes through its live handle and is the BASELINE in each
// loop: it cannot fail for this defect, it pins what an untouched channel keeps.
describe("save() leaves untouched structured channels intact", () => {
  const BACKENDS = ["wasi", "emscripten"] as const;
  const enc = new TextEncoder();

  const cat = (...parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };
  const u32 = (n: number) =>
    new Uint8Array([
      (n >>> 24) & 255,
      (n >>> 16) & 255,
      (n >>> 8) & 255,
      n & 255,
    ]);
  const synchsafe = (n: number) =>
    new Uint8Array([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);

  function occurrences(haystack: Uint8Array, needle: Uint8Array): number {
    let found = 0;
    outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      found++;
    }
    return found;
  }

  async function titleOnlySave(
    backend: (typeof BACKENDS)[number],
    bytes: Uint8Array,
  ): Promise<Uint8Array> {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(bytes.slice());
    try {
      file.tag().setTitle("title only");
      expect(file.save(), `${backend}: save() must succeed`).toStrictEqual(
        true,
      );
      return file.getFileBuffer();
    } finally {
      file.dispose();
    }
  }

  // A PICTURE block right after STREAMINFO; the fixture's VORBIS_COMMENT stays
  // the last block. The marker spans description through color count.
  const PICTURE_MARKER = cat(
    enc.encode("COVER-MARKER"),
    u32(600),
    u32(400),
    u32(24),
    u32(0),
  );
  function flacWithPicture(flac: Uint8Array): Uint8Array {
    const mime = enc.encode("image/png");
    const data = new Uint8Array(64).fill(7);
    const body = cat(
      u32(3),
      u32(mime.length),
      mime,
      u32(12),
      PICTURE_MARKER,
      u32(data.length),
      data,
    );
    const header = new Uint8Array([
      6,
      (body.length >> 16) & 255,
      (body.length >> 8) & 255,
      body.length & 255,
    ]);
    const streamInfoEnd = 4 + 4 + 34;
    return cat(
      flac.subarray(0, streamInfoEnd),
      header,
      body,
      flac.subarray(streamInfoEnd),
    );
  }

  function id3Frame(id: string, body: Uint8Array): Uint8Array {
    return cat(enc.encode(id), synchsafe(body.length), new Uint8Array(2), body);
  }
  function mp3WithRichChapter(mp3: Uint8Array): Uint8Array {
    const existing =
      mp3[0] === 0x49 && mp3[1] === 0x44 && mp3[2] === 0x33
        ? 10 + ((mp3[6] << 21) | (mp3[7] << 14) | (mp3[8] << 7) | mp3[9])
        : 0;
    const text = (s: string) => cat(new Uint8Array([3]), enc.encode(s));
    const chap = id3Frame(
      "CHAP",
      cat(
        enc.encode("ch0\0"),
        u32(0),
        u32(2000),
        u32(0xffffffff),
        u32(0xffffffff),
        id3Frame("TIT2", text("Intro")),
        id3Frame("TIT3", text("SUBTITLE-MARKER")),
        id3Frame(
          "WXXX",
          cat(text("link\0"), enc.encode("https://example.invalid/URL-MARKER")),
        ),
      ),
    );
    const frames = cat(id3Frame("TIT2", text("Song")), chap);
    const header = cat(
      enc.encode("ID3"),
      new Uint8Array([4, 0, 0]),
      synchsafe(frames.length),
    );
    return cat(header, frames, mp3.subarray(existing));
  }

  const cases: {
    name: string;
    seed: () => Promise<Uint8Array>;
    markers: string[] | Uint8Array[];
  }[] = [
    {
      name: "FLAC 0-100 Xiph RATING",
      seed: async () => {
        const em = await TagLib.initialize({ forceWasmType: "emscripten" });
        const file = await em.open(
          new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        );
        file.setProperty("RATING", "5");
        file.save();
        const out = file.getFileBuffer();
        file.dispose();
        return out;
      },
      markers: ["RATING=5"],
    },
    {
      name: "FLAC picture dimensions",
      seed: async () =>
        flacWithPicture(new Uint8Array(await readFile(FIXTURE_PATH.flac))),
      markers: [PICTURE_MARKER],
    },
    {
      name: "MP3 CHAP subtitle and URL sub-frames",
      seed: async () =>
        mp3WithRichChapter(new Uint8Array(await readFile(FIXTURE_PATH.mp3))),
      markers: ["SUBTITLE-MARKER", "URL-MARKER"],
    },
    {
      name: "M4A Nero chpl atom alongside QuickTime chapters",
      seed: async () =>
        new Uint8Array(
          await readFile("tests/test-files/mp4/chapters-both.m4a"),
        ),
      markers: ["chpl"],
    },
  ];

  for (const { name, seed, markers } of cases) {
    it(`a title-only save keeps the ${name} on both backends`, async () => {
      const seeded = await seed();
      const needles = markers.map((m) =>
        typeof m === "string" ? enc.encode(m) : m,
      );
      const before = needles.map((n) => occurrences(seeded, n));
      expect(
        before.every((c) => c > 0),
        "seed must contain every marker",
      ).toStrictEqual(true);
      for (const backend of BACKENDS) {
        const saved = await titleOnlySave(backend, seeded);
        expect(
          needles.map((n) => occurrences(saved, n)),
          `${backend}: ${name} must survive a title-only save`,
        ).toStrictEqual(before);
      }
    });
  }

  // A save-as saves the SAME live object (path-backed through private bytes on
  // WASI; buffer-backed on Emscripten) or, for a partial handle, replays its
  // recorded edits onto a fresh full handle, so an untouched channel is never
  // damaged.
  const SAVE_AS_VIAS = [
    "path-mode save-as",
    "full-load save-as",
    "partial-load save",
  ] as const;
  const openSaveAs = async (
    via: (typeof SAVE_AS_VIAS)[number],
    tl: TagLib,
    seeded: Uint8Array,
    sourcePath: string,
  ) => {
    if (via === "path-mode save-as") return tl.open(sourcePath);
    if (via === "full-load save-as") return tl.open(seeded.slice());
    return tl.open(new File([seeded.slice()], "seeded.flac"), {
      partial: true,
      maxHeaderSize: 4096,
      maxFooterSize: 1024,
    });
  };
  for (const via of SAVE_AS_VIAS) {
    it(`a ${via} keeps untouched FLAC picture dimensions on both backends`, async () => {
      const seeded = flacWithPicture(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      const sourcePath = await createTempFile(".flac");
      await writeFile(sourcePath, seeded);
      for (const backend of BACKENDS) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await openSaveAs(via, tl, seeded, sourcePath);
        const targetPath = await createTempFile(".flac");
        try {
          if (via === "partial-load save") {
            expectThrows(
              () => file.getFileBuffer(),
              FileOperationError,
              "partially loaded",
            );
          }
          file.tag().setTitle("title only");
          await file.saveToFile(targetPath);
        } finally {
          file.dispose();
        }
        const saved = new Uint8Array(await readFile(targetPath));
        expect(
          occurrences(saved, PICTURE_MARKER),
          `${backend}: ${via} must keep the untouched picture`,
        ).toStrictEqual(1);
      }
    });
  }

  for (const via of SAVE_AS_VIAS) {
    it(`a ${via} carries a picture the caller added on both backends`, async () => {
      const seeded = flacWithPicture(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      const sourcePath = await createTempFile(".flac");
      await writeFile(sourcePath, seeded);
      for (const backend of BACKENDS) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await openSaveAs(via, tl, seeded, sourcePath);
        const targetPath = await createTempFile(".flac");
        try {
          if (via === "partial-load save") {
            expectThrows(
              () => file.getFileBuffer(),
              FileOperationError,
              "partially loaded",
            );
          }
          file.addPicture(TEST_PICTURES.frontCover);
          await file.saveToFile(targetPath);
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(
          new Uint8Array(await readFile(targetPath)),
        );
        const descriptions = reopened.getPictures().map((p) => p.description);
        reopened.dispose();
        expect(
          descriptions.includes(TEST_PICTURES.frontCover.description),
          `${backend}: ${via} must write the added picture`,
        ).toStrictEqual(true);
      }
    });
  }

  // taglib-6ubi.9: the raw APIC frame and the typed picture list are one
  // storage. addPicture must append to every picture the file holds, including
  // one written through the raw frame API, so a raw write + save + addPicture
  // + save keeps both. Before the fix each backend's handle still described
  // the pre-raw picture list after the first save, so the second save's
  // replace-all picture write erased the raw frame.
  it("keeps a raw-written APIC picture through a later addPicture and save on both backends", async () => {
    // APIC body: ISO-8859-1 encoding, MIME, Front Cover (3), description, data.
    const rawApic = cat(
      new Uint8Array([0x00]),
      enc.encode("image/jpeg"),
      new Uint8Array([0x00, 0x03]),
      enc.encode("raw cover"),
      new Uint8Array([0x00, 0xff, 0xd8, 0xff, 0xd9]),
    );
    const source = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      try {
        file.setId3v2Frames("APIC", [rawApic]);
        expect(file.save(), `${backend}: first save`).toStrictEqual(true);
        file.addPicture(TEST_PICTURES.frontCover);
        expect(file.save(), `${backend}: second save`).toStrictEqual(true);
        const saved = file.getFileBuffer();
        const reopened = await tl.open(saved.slice());
        const descriptions = reopened.getPictures().map((p) => p.description);
        const frames = reopened.getId3v2Frames("APIC").length;
        reopened.dispose();
        expect(
          descriptions,
          `${backend}: both pictures must survive`,
        ).toStrictEqual(expect.arrayContaining(["raw cover", "Front cover"]));
        expect(
          descriptions.length,
          `${backend}: no duplicate pictures`,
        ).toStrictEqual(2);
        expect(
          frames,
          `${backend}: both APIC frames must survive`,
        ).toStrictEqual(2);
      } finally {
        file.dispose();
      }
    }
  });

  // A save-as must carry an explicit removePictures(): the live object holds
  // the clear, and no untouched channel is re-applied over it.
  for (const via of SAVE_AS_VIAS) {
    it(`a ${via} carries removePictures() on both backends`, async () => {
      const seeded = flacWithPicture(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      const sourcePath = await createTempFile(".flac");
      await writeFile(sourcePath, seeded);
      for (const backend of BACKENDS) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await openSaveAs(via, tl, seeded, sourcePath);
        const targetPath = await createTempFile(".flac");
        try {
          if (via === "partial-load save") {
            expectThrows(
              () => file.getFileBuffer(),
              FileOperationError,
              "partially loaded",
            );
          }
          file.removePictures();
          await file.saveToFile(targetPath);
        } finally {
          file.dispose();
        }
        const saved = new Uint8Array(await readFile(targetPath));
        expect(
          occurrences(saved, PICTURE_MARKER),
          `${backend}: ${via} must drop the removed picture`,
        ).toStrictEqual(0);
      }
    });
  }

  // WMA surfaced its binary WM/Picture attribute as a text property holding
  // "", and writing that back replaced the picture with an empty string. A
  // save that re-applied pictures hid it; one that leaves them alone did not.
  // The Emscripten half is a BASELINE: its save already kept the picture.
  for (const edit of ["title-only save", "partial setProperties"] as const) {
    it(`a WMA ${edit} keeps its picture on both backends`, async () => {
      const wasi = await TagLib.initialize({ forceWasmType: "wasi" });
      const seedFile = await wasi.open(
        new Uint8Array(await readFile(FIXTURE_PATH.wma)),
      );
      seedFile.addPicture(TEST_PICTURES.frontCover);
      expect(seedFile.save(), "seed save").toStrictEqual(true);
      const seeded = seedFile.getFileBuffer();
      seedFile.dispose();
      for (const backend of BACKENDS) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seeded.slice());
        if (edit === "title-only save") file.tag().setTitle("title only");
        else file.setProperties({ albumArtist: ["Merged"] });
        expect(file.save(), `${backend}: save() must succeed`).toStrictEqual(
          true,
        );
        const saved = file.getFileBuffer();
        file.dispose();
        // Read through WASI: Emscripten cannot read WMA pictures (taglib-6ubi.3).
        const check = await wasi.open(saved.slice());
        const persisted = check.getPictures().map((p) => p.data.length);
        check.dispose();
        expect(
          { pictures: persisted },
          `${backend}: the WMA picture must survive a ${edit}`,
        ).toStrictEqual({ pictures: [TEST_PICTURES.frontCover.data.length] });
      }
    });
  }

  it("a staged raw ID3v2 frame removal is not re-applied on a later save on both backends", async () => {
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      file.removeId3v2Frames("APIC");
      expect(file.save(), `${backend}: first save`).toStrictEqual(true);
      file.addPicture(TEST_PICTURES.frontCover);
      expect(file.save(), `${backend}: second save`).toStrictEqual(true);
      const saved = file.getFileBuffer();
      file.dispose();

      const reopened = await tl.open(saved);
      expect(
        reopened.getPictures().length,
        `${backend}: the picture added after the removal must persist`,
      ).toStrictEqual(1);
      reopened.dispose();
    }
  });
});
