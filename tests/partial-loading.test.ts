/**
 * Tests for Smart Partial Loading functionality
 */

import { afterAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { expectDefined, expectThrows } from "./_assert-helpers.ts";
import { FileOperationError } from "../src/errors.ts";
import {
  cleanupTempFiles,
  createTempFile,
  TEST_PICTURES,
} from "./test-utils.ts";
import { TagLib } from "../src/taglib.ts";
import { join } from "node:path";

const TEST_FILES_DIR = join(process.cwd(), "tests/test-files");

afterAll(cleanupTempFiles);

/**
 * The fixture's audio carrying an ID3v2.3 tag of `frameCount` TXXX frames, each
 * `payloadSize` bytes, so the tag overruns any header window smaller than their
 * total. Spread over several frames rather than one huge one because a single
 * value above 1 MB hits the msgpack decoder's string cap on WASI, which is a
 * different limit than the one under test. Sizes follow ID3v2.3: the tag header
 * is syncsafe (7 bits per byte), frame headers are plain 32-bit big-endian.
 */
function oversizedTagMp3(payloadSize: number, frameCount: number): Uint8Array {
  const src = new Uint8Array(
    readFileSync(join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3")),
  );
  let audioStart = 0;
  if (String.fromCharCode(...src.slice(0, 3)) === "ID3") {
    audioStart =
      10 + ((src[6] << 21) | (src[7] << 14) | (src[8] << 7) | src[9]);
  }
  const audio = src.slice(audioStart);

  const frames: Uint8Array[] = [];
  for (let i = 0; i < frameCount; i++) {
    const payload = new Uint8Array(payloadSize);
    // encoding byte, then a unique description so the frames stay distinct
    const desc = new TextEncoder().encode(`PAD${i}\0`);
    payload.set(desc, 1);
    payload.fill(0x41, 1 + desc.length);
    const frame = new Uint8Array(10 + payload.length);
    frame.set(new TextEncoder().encode("TXXX"), 0);
    frame[4] = (payload.length >>> 24) & 0xff;
    frame[5] = (payload.length >>> 16) & 0xff;
    frame[6] = (payload.length >>> 8) & 0xff;
    frame[7] = payload.length & 0xff;
    frame.set(payload, 10);
    frames.push(frame);
  }

  const tagSize = frames.reduce((n, f) => n + f.length, 0);
  const header = new Uint8Array(10);
  header.set(new TextEncoder().encode("ID3"), 0);
  header[3] = 3;
  header[6] = (tagSize >>> 21) & 0x7f;
  header[7] = (tagSize >>> 14) & 0x7f;
  header[8] = (tagSize >>> 7) & 0x7f;
  header[9] = tagSize & 0x7f;

  const parts = [header, ...frames, audio];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

describe("Partial Loading", () => {
  it("should load file with partial option", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const filePath = join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
    const file = await taglib.open(filePath, { partial: true });

    const tag = file.tag();
    expectDefined(tag.title);
    expectDefined(tag.artist);

    file.dispose();
  });

  it("should use default sizes when not specified", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const filePath = join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
    const file = await taglib.open(filePath, { partial: true });

    const tag = file.tag();
    expectDefined(tag);

    file.dispose();
  });

  it("should work with File objects in browser-like environment", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const fileData = new Uint8Array(
      await readFile(join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3")),
    );
    const file = {
      size: fileData.byteLength,
      slice: (start: number, end: number) => ({
        arrayBuffer: async () => fileData.slice(start, end).buffer,
      }),
    };

    const audioFile = await taglib.open(fileData);
    expectDefined(audioFile.tag());
    audioFile.dispose();
  });

  it("should fallback to full loading for small files", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const filePath = join(TEST_FILES_DIR, "wav/kiss-snippet.wav");
    const file = await taglib.open(filePath, {
      partial: true,
      maxHeaderSize: 1024 * 1024,
      maxFooterSize: 128 * 1024,
    });

    const tag = file.tag();
    expectDefined(tag);

    file.dispose();
  });

  it("should handle save with partial loading", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const filePath = join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
    // A temp path, not a fixture-dir one: this file exists only between the
    // write and the rm, and folder-api scans tests/test-files concurrently
    // (taglib-otze).
    const outputPath = await createTempFile(".mp3");

    const file = await taglib.open(filePath, { partial: true });

    const tag = file.tag();
    const originalTitle = tag.title;
    tag.setTitle("Partial Load Test");
    tag.setArtist("Test Artist");

    await file.saveToFile(outputPath);
    file.dispose();

    const savedFile = await taglib.open(outputPath);
    const savedTag = savedFile.tag();
    expect(savedTag.title).toStrictEqual("Partial Load Test");
    expect(savedTag.artist).toStrictEqual("Test Artist");
    savedFile.dispose();

    await rm(outputPath);
  });

  it("should preserve audio data when saving partially loaded file", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const filePath = join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
    const outputPath = await createTempFile(".mp3");

    const originalData = new Uint8Array(await readFile(filePath));
    const originalSize = originalData.byteLength;

    const file = await taglib.open(filePath, { partial: true });
    file.tag().setTitle("Size Test");
    await file.saveToFile(outputPath);
    file.dispose();

    const savedData = new Uint8Array(await readFile(outputPath));
    const savedSize = savedData.byteLength;

    const sizeDiff = Math.abs(savedSize - originalSize);
    expect(
      sizeDiff < 10240,
      `File size changed too much: ${sizeDiff} bytes`,
    ).toBeTruthy();

    await rm(outputPath);
  });

  it("should throw error when calling save() on partially loaded file", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const filePath = join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
    const file = await taglib.open(filePath, {
      partial: true,
      maxHeaderSize: 10 * 1024,
      maxFooterSize: 5 * 1024,
    });

    try {
      file.save();
      expect(false, "Should have thrown error").toBeTruthy();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      expect(
        error.message.includes("Cannot save partially loaded file directly"),
      ).toBeTruthy();
    }

    file.dispose();
  });

  it("should work with custom header/footer sizes", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const filePath = join(TEST_FILES_DIR, "flac/kiss-snippet.flac");
    const file = await taglib.open(filePath, {
      partial: true,
      maxHeaderSize: 2 * 1024 * 1024,
      maxFooterSize: 256 * 1024,
    });

    const tag = file.tag();
    expectDefined(tag);

    file.dispose();
  });

  const NO_XING = join(TEST_FILES_DIR, "mp3/bitrate-mode/no-xing.mp3");

  for (const backend of ["wasi", "emscripten"] as const) {
    it(`[${backend}] loads a large CBR MP3 without Xing fully under partial options`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const bytes = new Uint8Array(await readFile(NO_XING));
      const full = await taglib.open(bytes, { partial: false });
      const fullDuration = full.audioProperties()?.durationMs;
      full.dispose();
      const file = await taglib.open(new File([bytes], "no-xing.mp3"), {
        partial: true,
        maxHeaderSize: 4096,
        maxFooterSize: 1024,
      });
      try {
        expect(file.audioProperties()?.durationMs).toStrictEqual(fullDuration);
        // Without a declared frame count the spliced image has synthetic
        // geometry, so the producer must have loaded the complete file.
        expect(file.getFileBuffer().length).toStrictEqual(bytes.length);
      } finally {
        file.dispose();
      }
    });
  }

  it("[emscripten] loads a CBR MP3 without Xing fully from a path", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const bytes = new Uint8Array(await readFile(NO_XING));
    const path = await createTempFile(".mp3");
    await writeFile(path, bytes);
    try {
      const file = await taglib.open(path, {
        partial: true,
        maxHeaderSize: 4096,
        maxFooterSize: 1024,
      });
      try {
        expect(file.getFileBuffer().length).toStrictEqual(bytes.length);
      } finally {
        file.dispose();
      }
    } finally {
      await rm(path).catch(() => {});
    }
  });

  // Regression: taglib-upg — the partial-load saveToFile branch dropped chapters
  // and ratings. WASI path-opens never partial-load (they use path-mode), so this
  // is exercised on Emscripten, where partial loading actually engages.
  it("should preserve chapters and ratings set on a partially loaded file (taglib-upg)", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    // Isolated copies in the temp dir — never mutate the shared fixture, and
    // never land inside tests/test-files, which folder-api scans concurrently
    // (taglib-otze).
    const src = await createTempFile(".mp3");
    const out = await createTempFile(".mp3");
    await writeFile(
      src,
      new Uint8Array(
        await readFile(join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3")),
      ),
    );
    try {
      const file = await taglib.open(src, {
        partial: true,
        maxHeaderSize: 10 * 1024,
        maxFooterSize: 5 * 1024,
      });
      file.setChapters([{ startTimeMs: 0, title: "Intro", id: "ch1" }]);
      file.setRatings([{ rating: 0.8, email: "a@b.c", counter: 3 }]);
      await file.saveToFile(out);
      file.dispose();

      const reopened = await taglib.open(new Uint8Array(await readFile(out)));
      try {
        expect(reopened.getChapters().length, "chapters dropped").toStrictEqual(
          1,
        );
        expect(reopened.getRatings().length, "ratings dropped").toStrictEqual(
          1,
        );
      } finally {
        reopened.dispose();
      }
    } finally {
      await rm(src).catch(() => {});
      await rm(out).catch(() => {});
    }
  });

  // Regression: taglib-upg — the partial-load saveToFile branch dropped chapters
  // and ratings. WASI path-opens never partial-load (they use path-mode), so this
  // is exercised on Emscripten, where partial loading actually engages.
  it("should preserve chapters with an explicit end and ratings saved in place on a partial load (taglib-upg)", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    // Isolated copy in the temp dir — never mutate the shared fixture, and
    // never land inside tests/test-files, which folder-api scans concurrently
    // (taglib-otze). A partial handle publishes only over its own source, so
    // the edit is saved in place and reopened from that path.
    const src = await createTempFile(".mp3");
    await writeFile(
      src,
      new Uint8Array(
        await readFile(join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3")),
      ),
    );
    try {
      const file = await taglib.open(src, {
        partial: true,
        maxHeaderSize: 10 * 1024,
        maxFooterSize: 5 * 1024,
      });
      file.setChapters([
        { startTimeMs: 0, endTimeMs: 1000, title: "Intro", id: "ch1" },
      ]);
      file.setRatings([{ rating: 0.8, email: "a@b.c", counter: 3 }]);
      await file.saveToFile();
      file.dispose();

      const reopened = await taglib.open(new Uint8Array(await readFile(src)));
      try {
        expect(reopened.getChapters().length, "chapters dropped").toStrictEqual(
          1,
        );
        expect(reopened.getRatings().length, "ratings dropped").toStrictEqual(
          1,
        );
      } finally {
        reopened.dispose();
      }
    } finally {
      await rm(src).catch(() => {});
    }
  });

  // Regression: taglib-d14 — a partial save must publish the live object's
  // deletion, not re-add it from a reloaded projection. Emscripten-only (WASI
  // path-opens are full loads).
  it("propagates a text-property deletion on a partial load, preserving other tags (taglib-d14)", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const src = await createTempFile(".mp3");
    const out = await createTempFile(".mp3");
    await writeFile(
      src,
      new Uint8Array(
        await readFile(join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3")),
      ),
    );
    try {
      // Seed three text props on the full file.
      const seed = await taglib.open(src);
      seed.setProperties({
        title: ["Keep Title"],
        artist: ["Keep Artist"],
        albumArtist: ["Delete Me"],
      });
      seed.save();
      await writeFile(src, seed.getFileBuffer());
      seed.dispose();

      // Partial-load, then delete only albumArtist.
      const file = await taglib.open(src, {
        partial: true,
        maxHeaderSize: 10 * 1024,
        maxFooterSize: 5 * 1024,
      });
      expect(
        file.properties().albumArtist,
        "precondition: albumArtist present in partial header",
      ).toStrictEqual(["Delete Me"]);
      file.setProperties({ albumArtist: [] });
      await file.saveToFile(out);
      file.dispose();

      const reopened = await taglib.open(new Uint8Array(await readFile(out)));
      const result = {
        albumArtist: reopened.properties().albumArtist,
        title: reopened.properties().title,
        artist: reopened.properties().artist,
      };
      reopened.dispose();

      expect(result).toStrictEqual({
        albumArtist: undefined,
        title: ["Keep Title"],
        artist: ["Keep Artist"],
      });
    } finally {
      await rm(src).catch(() => {});
      await rm(out).catch(() => {});
    }
  });

  // Partial loading concatenates the file's first maxHeaderSize bytes with its
  // last maxFooterSize bytes and discards the middle. When the metadata is
  // bigger than the header window that cuts the tag mid-structure and splices
  // unrelated footer bytes onto the cut, so TagLib parses whatever lands there.
  // Measured on a real library before the fix: 18 of 40 large MP3s read back
  // DIFFERENT metadata this way, silently — and the malformed image also tripped
  // the double free in taglib-f5hp, trapping the whole module.
  //
  // A partial read must therefore agree with a full read, always. The check is
  // "same answer either way" rather than a fixed expectation, so it holds
  // whichever path the loader picks.
  for (const backend of ["wasi", "emscripten"] as const) {
    it(`agrees with a full load when metadata exceeds the header window [${backend}]`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const path = await createTempFile(".mp3");
      try {
        // Built by hand rather than written through the library, so the fixture
        // does not depend on the write path this test is not exercising: the
        // fixture's audio behind one oversized TXXX frame that pushes the
        // ID3v2 tag past the 1 MB header window.
        await writeFile(path, oversizedTagMp3(400_000, 4));
        const size = (await stat(path)).size;
        expect(
          size > 1024 * 1024 + 128 * 1024,
          `fixture must exceed the partial-load threshold, got ${size}`,
        ).toBeTruthy();

        // A path input on WASI returns from taglib-class.ts:99-127 BEFORE
        // partial loading is considered, so opening by path here compared a
        // full read against a full read and could not fail. A File input takes
        // the same loadAudioData branch on both backends, so it actually
        // exercises the gate under test.
        const source =
          backend === "wasi"
            ? new File([new Uint8Array(await readFile(path))], "oversized.mp3")
            : path;
        const readWith = async (options?: { partial: boolean }) => {
          const f = await taglib.open(source, options);
          try {
            return JSON.stringify(f.properties());
          } finally {
            f.dispose();
          }
        };

        expect(
          await readWith(),
          `${backend}: the default (partial) read disagrees with a full read`,
        ).toStrictEqual(await readWith({ partial: false }));
      } finally {
        await rm(path).catch(() => {});
      }
    });
  }
});

// A partial load hands TagLib only the header and footer windows. An API that
// returns or writes that spliced image as "the file" destroys the audio in
// between, so every such path must load the full file or refuse loudly.
describe("a spliced partial image never escapes as the file", () => {
  const BACKENDS = ["wasi", "emscripten"] as const;
  const TARGET_BYTES = 1_500_000;

  // Repeats the fixture's MPEG frames past the default 1 MiB + 128 KiB windows.
  function largeMp3(targetBytes = TARGET_BYTES): Uint8Array {
    const mp3 = readFileSync(join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3"));
    const tagEnd =
      10 + ((mp3[6] << 21) | (mp3[7] << 14) | (mp3[8] << 7) | mp3[9]);
    const audio = mp3.subarray(tagEnd);
    const copies = Math.ceil(targetBytes / audio.length);
    const out = new Uint8Array(tagEnd + audio.length * copies);
    out.set(mp3.subarray(0, tagEnd), 0);
    for (let i = 0; i < copies; i++) out.set(audio, tagEnd + i * audio.length);
    return out;
  }

  // The MPEG frames between the ID3v2 tag and any ID3v1 trailer. Duration is
  // no proxy for them: the fixture's Xing header fixes it whatever the length.
  function audioPayload(bytes: Uint8Array): { length: number; sha256: string } {
    const tagEnd =
      10 + ((bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9]);
    const v1 = bytes.length - 128;
    const hasV1 =
      bytes[v1] === 0x54 && bytes[v1 + 1] === 0x41 && bytes[v1 + 2] === 0x47;
    const payload = bytes.subarray(tagEnd, hasV1 ? v1 : bytes.length);
    return {
      length: payload.length,
      sha256: createHash("sha256").update(payload).digest("hex"),
    };
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] getFileBuffer() refuses a partially loaded File`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const big = largeMp3();
      const file = await tl.open(new File([big.slice()], "big.mp3"));
      try {
        file.tag().setTitle("edited");
        expectThrows(() => file.getFileBuffer(), FileOperationError, "partial");
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] edit(File) returns the complete edited file`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const big = largeMp3();
      const edited = await tl.edit(
        new File([big.slice()], "big.mp3"),
        (file) => {
          file.tag().setTitle("edited");
        },
      );
      const reopened = await tl.open(edited.slice(), { partial: false });
      const title = reopened.tag().title;
      reopened.dispose();
      expect({ title, audio: audioPayload(edited) }).toStrictEqual({
        title: "edited",
        audio: audioPayload(big),
      });
    });

    // WASI opens a path in path mode, never partially: its half is a BASELINE
    // that cannot fail for this defect, it pins the expected result.
    it(`[${backend}] a second saveToFile() of a partially opened path keeps the audio`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const big = largeMp3();
      const path = await createTempFile(".mp3");
      await writeFile(path, big);
      const file = await tl.open(path);
      try {
        file.tag().setTitle("first");
        await file.saveToFile();
        file.tag().setTitle("second");
        await file.saveToFile();
      } finally {
        file.dispose();
      }
      const saved = new Uint8Array(await readFile(path));
      const reopened = await tl.open(saved.slice(), { partial: false });
      const title = reopened.tag().title;
      reopened.dispose();
      expect({ title, audio: audioPayload(saved) }).toStrictEqual({
        title: "second",
        audio: audioPayload(big),
      });
    });

    // A later save must rebuild from this file's own source: rebuilding from
    // the previous target pulled in whatever audio that path held by then.
    it(`[${backend}] a later saveToFile() never takes audio from an earlier target`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const mine = largeMp3();
      const other = largeMp3(TARGET_BYTES + 200_000);
      const first = await createTempFile(".mp3");
      const second = await createTempFile(".mp3");
      const file = await tl.open(new File([mine.slice()], "mine.mp3"));
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        file.tag().setTitle("first");
        await file.saveToFile(first);
        await writeFile(first, other);
        file.tag().setTitle("second");
        await file.saveToFile(second);
      } finally {
        file.dispose();
      }
      const saved = new Uint8Array(await readFile(second));
      expect(audioPayload(saved)).toStrictEqual(audioPayload(mine));
    });

    it(`[${backend}] a removal after an earlier partial saveToFile() stays removed`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const target = await createTempFile(".mp3");
      const file = await tl.open(new File([largeMp3().slice()], "big.mp3"));
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        file.setProperties({ mood: ["Transient"] });
        file.addPicture(TEST_PICTURES.frontCover);
        await file.saveToFile(target);
        file.setProperties({ mood: [] });
        file.removePictures();
        await file.saveToFile(target);
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(new Uint8Array(await readFile(target)), {
        partial: false,
      });
      const result = {
        mood: reopened.properties().mood,
        pictures: reopened.getPictures().length,
      };
      reopened.dispose();
      expect(result).toStrictEqual({ mood: undefined, pictures: 0 });
    });

    // An in-place save makes the source hold the handle's state, so a key added
    // before it and removed after it must be removed by the next save.
    // WASI opens a path in path mode, never partially: its half is a BASELINE.
    it(`[${backend}] a removal after an in-place partial saveToFile() stays removed`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const path = await createTempFile(".mp3");
      await writeFile(path, largeMp3());
      const file = await tl.open(path);
      try {
        file.setProperties({ mood: ["Transient"] });
        await file.saveToFile();
        file.setProperties({ mood: [] });
        await file.saveToFile();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(new Uint8Array(await readFile(path)), {
        partial: false,
      });
      const mood = reopened.properties().mood;
      reopened.dispose();
      expect(mood).toBeUndefined();
    });
  }
});

// A file is loaded partly only when its header and trailer state the duration
// (partialGeometryAvailable), so the last chapter can end with the track. A file
// with QuickTime chapters is loaded whole: their text lies in the mdat.
describe("partial handles end the last chapter where the whole file does", () => {
  const BACKENDS = ["wasi", "emscripten"] as const;
  const MP3 = join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");
  const ALAC = join(TEST_FILES_DIR, "mp4/alac.m4a");
  const MP3_WINDOWS = {
    partial: true,
    maxHeaderSize: 10 * 1024,
    maxFooterSize: 5 * 1024,
  } as const;
  const MP4_WINDOWS = {
    partial: true,
    maxHeaderSize: 4096,
    maxFooterSize: 1024,
  } as const;

  function freeAtom(totalSize: number): Uint8Array {
    const atom = new Uint8Array(totalSize);
    new DataView(atom.buffer).setUint32(0, totalSize);
    atom.set(new TextEncoder().encode("free"), 4);
    return atom;
  }

  /** A faststart MP4 (moov in the header) with a real QuickTime chapter track. */
  async function faststartQuickTimeChapters(): Promise<Uint8Array> {
    const base = new Uint8Array(readFileSync(ALAC));
    const padded = new Uint8Array(base.length + 8192);
    padded.set(base, 0);
    padded.set(freeAtom(8192), base.length);
    const tl = await TagLib.initialize({ forceWasmType: "wasi" });
    const seed = await tl.open(padded, { partial: false });
    try {
      seed.setChapters(
        [
          { startTimeMs: 0, title: "Intro" },
          { startTimeMs: 1000, title: "Chapter 1" },
        ],
        { mp4ChapterStyle: "quicktime" },
      );
      expect(seed.save(), "seed save").toStrictEqual(true);
      return seed.getFileBuffer();
    } finally {
      seed.dispose();
    }
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] loads a faststart MP4 with QuickTime chapters fully when partial is requested`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await faststartQuickTimeChapters();
      expect(seed.length > 4096 + 1024).toStrictEqual(true);
      const file = await tl.open(
        new File([new Uint8Array(seed)], "chapters-qt-faststart.m4a"),
        MP4_WINDOWS,
      );
      const dst = await createTempFile(".m4a");
      try {
        // A partial handle refuses getFileBuffer; a full load returns the bytes.
        expect(
          file.getFileBuffer().length,
          "QuickTime chapters must force a full load",
        ).toStrictEqual(seed.length);
        expect(
          file.getChapters().map((c) => c.title),
          "chapters readable",
        ).toStrictEqual(["Intro", "Chapter 1"]);
        file.setChapters([
          { startTimeMs: 0, title: "Updated" },
          { startTimeMs: 1500, title: "Second" },
        ]);
        await file.saveToFile(dst);
      } finally {
        file.dispose();
      }
      try {
        const reopened = await tl.open(new Uint8Array(await readFile(dst)), {
          partial: false,
        });
        try {
          expect(reopened.getChapters().map((c) => c.title)).toStrictEqual([
            "Updated",
            "Second",
          ]);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dst).catch(() => {});
      }
    });

    it(`[${backend}] partial MP4 accepts setChapters without a last chapter end`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const base = new Uint8Array(readFileSync(ALAC));
      const padded = new Uint8Array(base.length + 8192);
      padded.set(base, 0);
      padded.set(freeAtom(8192), base.length);
      const dst = await createTempFile(".m4a");
      const file = await tl.open(new File([padded], "plain.m4a"), {
        ...MP4_WINDOWS,
        // The trailing free atom's header must be observable from the window.
        maxHeaderSize: 8192,
        maxFooterSize: 4096,
      });
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        file.setChapters([{ startTimeMs: 0, title: "Intro" }]);
        expect(file.getChapters().map((c) => c.endTimeMs)).toStrictEqual([
          file.audioProperties()?.durationMs,
        ]);
        await file.saveToFile(dst);
      } finally {
        file.dispose();
      }
      try {
        const reopened = await tl.open(new Uint8Array(await readFile(dst)), {
          partial: false,
        });
        try {
          expect(reopened.getChapters().map((c) => c.title)).toStrictEqual([
            "Intro",
          ]);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dst).catch(() => {});
      }
    });

    it(`[${backend}] a partial MP3 ends the last chapter with the track, as a full one does`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new File([new Uint8Array(await readFile(MP3))], "kiss.mp3"),
        MP3_WINDOWS,
      );
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        const full = await tl.open(MP3, { partial: false });
        const durationMs = full.audioProperties()?.durationMs;
        full.dispose();
        expect(durationMs).toBeGreaterThan(0);
        file.setChapters([{ startTimeMs: 0, title: "Intro" }]);
        const ends = () => file.getChapters().map((c) => c.endTimeMs);
        const before = ends();
        const dst = await createTempFile(".mp3");
        try {
          await file.saveToFile(dst);
          const saved = await tl.open(dst, { partial: false });
          const stored = saved.getChapters().map((c) => c.endTimeMs);
          saved.dispose();
          expect([before, stored, ends()]).toStrictEqual([
            [durationMs],
            [durationMs],
            [durationMs],
          ]);
        } finally {
          await rm(dst).catch(() => {});
        }
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] partial MP3 persists an explicit last chapter end`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dst = await createTempFile(".mp3");
      const file = await tl.open(
        new File([new Uint8Array(await readFile(MP3))], "kiss.mp3"),
        MP3_WINDOWS,
      );
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        file.setChapters([
          { startTimeMs: 0, title: "Intro" },
          { startTimeMs: 2000, endTimeMs: 4321, title: "Outro" },
        ]);
        await file.saveToFile(dst);
      } finally {
        file.dispose();
      }
      try {
        const reopened = await tl.open(new Uint8Array(await readFile(dst)), {
          partial: false,
        });
        try {
          const chapters = reopened.getChapters();
          expect(chapters.map((c) => c.title)).toStrictEqual([
            "Intro",
            "Outro",
          ]);
          expect(chapters[0].endTimeMs, "interior end").toStrictEqual(2000);
          expect(
            chapters[1].endTimeMs,
            "explicit last end persists",
          ).toStrictEqual(4321);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dst).catch(() => {});
      }
    });
  }
});

// Partial geometry must describe the real file, not the window image. Where
// the windows cannot establish every exposed measurement or trailer, the
// loader falls back to the complete file.
describe("partial geometry matches a full load or falls back", () => {
  const BACKENDS = ["wasi", "emscripten"] as const;
  const FLAC = join(TEST_FILES_DIR, "flac/kiss-snippet.flac");
  const OGG = join(TEST_FILES_DIR, "ogg/kiss-snippet.ogg");
  const MP3 = join(TEST_FILES_DIR, "mp3/kiss-snippet.mp3");

  async function fullProperties(
    backend: (typeof BACKENDS)[number],
    bytes: Uint8Array,
  ) {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(bytes, { partial: false });
    try {
      return file.audioProperties();
    } finally {
      file.dispose();
    }
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] large FLAC partial keeps the real bitrate`, async () => {
      const base = new Uint8Array(await readFile(FLAC));
      const bytes = new Uint8Array(2 * 1024 * 1024);
      bytes.set(base, 0);
      const expected = await fullProperties(backend, bytes);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new File([bytes], "large.flac"), {
        partial: true,
        maxHeaderSize: 4096,
        maxFooterSize: 1024,
      });
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        expect(file.audioProperties()).toStrictEqual(expected);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] FLAC with an ID3v1 trailer keeps truthful properties`, async () => {
      const bytes = new Uint8Array(
        await readFile(join(TEST_FILES_DIR, "flac/flac-appended-id3v1.flac")),
      );
      const expected = await fullProperties(backend, bytes);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new File([bytes], "with-id3v1.flac"), {
        partial: true,
        maxHeaderSize: 4096,
        maxFooterSize: 1024,
      });
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        expect(file.audioProperties()).toStrictEqual(expected);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] Ogg partial keeps the real duration and bitrate`, async () => {
      const bytes = new Uint8Array(await readFile(OGG));
      const expected = await fullProperties(backend, bytes);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new File([bytes], "kiss.ogg"), {
        partial: true,
        maxHeaderSize: 16384,
        maxFooterSize: 8192,
      });
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        expect(file.audioProperties()).toStrictEqual(expected);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] Ogg with a footer inside the final page falls back to a full load`, async () => {
      const bytes = new Uint8Array(await readFile(OGG));
      const expected = await fullProperties(backend, bytes);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new File([bytes], "kiss.ogg"), {
        partial: true,
        maxHeaderSize: 16384,
        maxFooterSize: 1024,
      });
      try {
        expect(file.getFileBuffer().length).toStrictEqual(bytes.length);
        expect(file.audioProperties()).toStrictEqual(expected);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] MPEG header ending after the Xing frame falls back to a full load`, async () => {
      const bytes = new Uint8Array(await readFile(MP3));
      const tagSize =
        ((bytes[6] & 0x7f) << 21) |
        ((bytes[7] & 0x7f) << 14) |
        ((bytes[8] & 0x7f) << 7) |
        (bytes[9] & 0x7f);
      const audioStart = 10 + tagSize;
      // kiss-snippet's first frame is MPEG-1 Layer III 128 kbps / 44.1 kHz.
      const frameLength = 417;
      const expected = await fullProperties(backend, bytes);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new File([bytes], "edge.mp3"), {
        partial: true,
        maxHeaderSize: audioStart + frameLength,
        maxFooterSize: 1024,
      });
      try {
        expect(file.getFileBuffer().length).toStrictEqual(bytes.length);
        expect(file.audioProperties()).toStrictEqual(expected);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] MPEG header including the next frame header stays partial`, async () => {
      const bytes = new Uint8Array(await readFile(MP3));
      const tagSize =
        ((bytes[6] & 0x7f) << 21) |
        ((bytes[7] & 0x7f) << 14) |
        ((bytes[8] & 0x7f) << 7) |
        (bytes[9] & 0x7f);
      const audioStart = 10 + tagSize;
      const frameLength = 417;
      const expected = await fullProperties(backend, bytes);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new File([bytes], "chain.mp3"), {
        partial: true,
        maxHeaderSize: audioStart + frameLength + 4,
        maxFooterSize: 1024,
      });
      try {
        expectThrows(
          () => file.getFileBuffer(),
          FileOperationError,
          "partially loaded",
        );
        expect(file.audioProperties()).toStrictEqual(expected);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a footer smaller than ID3v1 falls back to a full load`, async () => {
      const bytes = new Uint8Array(await readFile(MP3));
      const expected = await fullProperties(backend, bytes);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new File([bytes], "small-footer.mp3"), {
        partial: true,
        maxHeaderSize: 4096,
        maxFooterSize: 64,
      });
      try {
        expect(file.getFileBuffer().length).toStrictEqual(bytes.length);
        expect(file.audioProperties()).toStrictEqual(expected);
      } finally {
        file.dispose();
      }
    });
  }
});

// Slice 1b: a partial save replays the edits on the full file, and then
// settles the live handle on the rendered bytes, with the class chosen at
// open. The 512-byte head window hides the "MAC " at offset 600, so the
// window selects MPEG; a nameless reselection of the full bytes would pick
// APE (TagLib's probe finds "MAC " anywhere in the first KB) and render the
// MP3 through the APE writer.
describe("a partial save keeps the class chosen at open", () => {
  async function mp3WithHiddenApeMagic(): Promise<Uint8Array> {
    const bytes = new Uint8Array(
      await readFile(join(TEST_FILES_DIR, "mp3/bitrate-mode/cbr-lame.mp3")),
    );
    bytes.set(new TextEncoder().encode("MAC "), 600);
    return bytes;
  }

  const WINDOWS = { partial: true, maxHeaderSize: 512, maxFooterSize: 512 };

  for (const backend of ["wasi", "emscripten"] as const) {
    it(`[${backend}] two saves through one partial handle keep the MPEG writer`, async () => {
      const out1 = await createTempFile(".mp3");
      const out2 = await createTempFile(".mp3");
      try {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(
          new File([(await mp3WithHiddenApeMagic()).slice()], "audio.bin"),
          WINDOWS,
        );
        try {
          expectThrows(
            () => file.getFileBuffer(),
            FileOperationError,
            "partially loaded",
          );
          expect(file.getFormat()).toStrictEqual("MP3");
          file.tag().setTitle("First");
          await file.saveToFile(out1);
          expect(file.getFormat(), "the settled class").toStrictEqual("MP3");
          file.tag().setTitle("Second");
          await file.saveToFile(out2);
        } finally {
          file.dispose();
        }
        for (const [out, title] of [
          [out1, "First"],
          [out2, "Second"],
        ] as const) {
          const reopened = await tl.open({
            name: "out.mp3",
            data: new Uint8Array(await readFile(out)),
          });
          try {
            expect(reopened.getFormat()).toStrictEqual("MP3");
            expect(reopened.tag().title, out).toStrictEqual(title);
          } finally {
            reopened.dispose();
          }
        }
      } finally {
        await rm(out1).catch(() => {});
        await rm(out2).catch(() => {});
      }
    });
  }
});
