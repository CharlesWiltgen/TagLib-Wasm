/**
 * Partial saves: a partial handle records the caller's edits and never saves
 * its concatenated head+tail image. A save re-reads the complete source, opens
 * a fresh live handle over it, replays the recorded edits, and saves that.
 */
import { afterAll, describe, expect, it } from "vite-plus/test";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TagLib } from "../src/taglib.ts";
import { FileOperationError } from "../src/errors.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import {
  cleanupTempFiles,
  createTempFile,
  TEST_PICTURES,
} from "./test-utils.ts";

const FIXTURES = join(process.cwd(), "tests/test-files");
const MP3 = join(FIXTURES, "mp3/kiss-snippet.mp3");
const FLAC = join(FIXTURES, "flac/kiss-snippet.flac");
const OGG = join(FIXTURES, "ogg/kiss-snippet.ogg");
const ALAC = join(FIXTURES, "mp4/alac.m4a");

/** Small windows force a partial load on every fixture. */
const WINDOWS = {
  partial: true,
  maxHeaderSize: 4096,
  maxFooterSize: 1024,
} as const;
/** Ogg needs all three codec header packets and the complete final page. */
const OGG_WINDOWS = {
  partial: true,
  maxHeaderSize: 16384,
  maxFooterSize: 4096,
} as const;
/** alac.m4a is "faststart": moov (and the tag) precedes the media data. */
const MP4_WINDOWS = {
  partial: true,
  maxHeaderSize: 2048,
  maxFooterSize: 1024,
} as const;

type Backend = "wasi" | "emscripten";
const BACKENDS: readonly Backend[] = ["wasi", "emscripten"];

afterAll(cleanupTempFiles);

async function titleAt(path: string): Promise<string | undefined> {
  const tl = await TagLib.initialize({ forceWasmType: "wasi" });
  const file = await tl.open(path);
  try {
    return file.tag().title;
  } finally {
    file.dispose();
  }
}

async function bytesAt(path: string): Promise<Uint8Array<ArrayBuffer>> {
  return Uint8Array.from(await readFile(path));
}

/** The MPEG frames between the ID3v2 header and any ID3v1 trailer. */
function mp3AudioPayload(bytes: Uint8Array): Uint8Array {
  let start = 0;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const size =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    start = 10 + size;
  }
  const v1 = bytes.length - 128;
  const hasV1 =
    v1 >= 0 &&
    bytes[v1] === 0x54 &&
    bytes[v1 + 1] === 0x41 &&
    bytes[v1 + 2] === 0x47;
  return bytes.subarray(start, hasV1 ? v1 : bytes.length);
}

/** A format's fixture bytes; MP4 is seed-ed so the partial window has a tag. */
async function seedBytes(format: "mp3" | "flac" | "ogg" | "m4a") {
  if (format !== "m4a") {
    return bytesAt(format === "mp3" ? MP3 : format === "flac" ? FLAC : OGG);
  }
  const tl = await TagLib.initialize({ forceWasmType: "wasi" });
  const seed = await tl.open(await bytesAt(ALAC));
  try {
    seed.tag().setTitle("Seed Title");
    seed.tag().setArtist("Seed Artist");
    expect(seed.save()).toStrictEqual(true);
    return Uint8Array.from(seed.getFileBuffer());
  } finally {
    seed.dispose();
  }
}

const FORMATS = [
  { name: "MPEG", format: "mp3", windows: WINDOWS, ext: ".mp3" },
  { name: "FLAC", format: "flac", windows: WINDOWS, ext: ".flac" },
  { name: "Ogg", format: "ogg", windows: OGG_WINDOWS, ext: ".ogg" },
  { name: "MP4", format: "m4a", windows: MP4_WINDOWS, ext: ".m4a" },
] as const;

describe("partial save replays recorded edits", () => {
  for (const { name, format, windows, ext } of FORMATS) {
    for (const backend of BACKENDS) {
      it(`[${backend}] ${name}: replays an added picture to the destination`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const source = await seedBytes(format);
        const dst = await createTempFile(ext);
        try {
          const file = await tl.open(new File([source], `src${ext}`), windows);
          try {
            expectThrows(
              () => file.getFileBuffer(),
              FileOperationError,
              "partially loaded",
            );
            file.addPicture(TEST_PICTURES.frontCover);
            await file.saveToFile(dst);
          } finally {
            file.dispose();
          }
          const reopened = await tl.open(new Uint8Array(await readFile(dst)), {
            partial: false,
          });
          try {
            const pictures = reopened.getPictures();
            expect(pictures).toHaveLength(1);
            expect(pictures[0].mimeType).toStrictEqual("image/png");
            expect(pictures[0].data).toStrictEqual(
              TEST_PICTURES.frontCover.data,
            );
          } finally {
            reopened.dispose();
          }
        } finally {
          await rm(dst).catch(() => {});
        }
      });
    }
  }
});

describe("partial save-as to a different destination", () => {
  for (const { name, format, windows, ext } of FORMATS) {
    for (const backend of BACKENDS) {
      it(`[${backend}] ${name}: writes the destination and leaves the source untouched`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const source = await seedBytes(format);
        const sourcePath = await createTempFile(ext);
        await writeFile(sourcePath, source);
        const dst = await createTempFile(ext);
        try {
          const file = await tl.open(sourcePath, windows);
          try {
            if (backend === "emscripten") {
              expectThrows(
                () => file.getFileBuffer(),
                FileOperationError,
                "partially loaded",
              );
            }
            file.tag().setTitle("Save As Title");
            await file.saveToFile(dst);
          } finally {
            file.dispose();
          }
          expect(await titleAt(dst)).toStrictEqual("Save As Title");
          expect(
            await bytesAt(sourcePath),
            "the real source path must stay untouched",
          ).toStrictEqual(source);
        } finally {
          await rm(dst).catch(() => {});
          await rm(sourcePath).catch(() => {});
        }
      });
    }
  }
});

describe("partial save in place", () => {
  it("[emscripten] MPEG: title edits land in the source and keep the audio", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    const original = await bytesAt(MP3);
    await writeFile(path, original);
    try {
      const file = await tl.open(path, WINDOWS);
      try {
        file.tag().setTitle("In Place Title");
        await file.saveToFile();
        expect(await titleAt(path)).toStrictEqual("In Place Title");
        // A second in-place save on the SAME settled handle must start from
        // the rendered state, not a stale image.
        file.tag().setTitle("Second Title");
        await file.saveToFile();
      } finally {
        file.dispose();
      }
      expect(await titleAt(path)).toStrictEqual("Second Title");
      expect(
        mp3AudioPayload(await bytesAt(path)),
        "the audio payload must survive both saves",
      ).toStrictEqual(mp3AudioPayload(original));
    } finally {
      await rm(path).catch(() => {});
    }
  });

  it("[emscripten] a removal after an in-place partial save stays removed", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    await writeFile(path, await bytesAt(MP3));
    try {
      const file = await tl.open(path, WINDOWS);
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
    } finally {
      await rm(path).catch(() => {});
    }
  });

  it.fails("[emscripten] leaves an untouched owner's items intact [taglib-mfmy.3 2a]", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const seed = await mp3WithApeAndId3v1();
    const path = await createTempFile(".mp3");
    await writeFile(path, seed);
    try {
      const before = await bytesAt(path);
      const apeBefore = apeTagBytes(before);
      const v1Before = before.subarray(before.length - 128);
      const file = await tl.open(path, WINDOWS);
      try {
        // A non-basic property write reaches ID3v2 only; APEv2 and ID3v1 are
        // owners this edit never names.
        file.setProperties({ COMPOSER: ["Only V2"] });
        await file.saveToFile();
      } finally {
        file.dispose();
      }
      const saved = await bytesAt(path);
      const apeAfter = apeTagBytes(saved);
      // The item payload is untouched; TagLib's own save normalizes the
      // footer's "header present" flag bit, as it does for a full-handle save.
      expect(apeAfter.subarray(0, apeAfter.length - 32)).toStrictEqual(
        apeBefore.subarray(0, apeBefore.length - 32),
      );
      expect(apeAfter.length).toStrictEqual(apeBefore.length);
      expect(saved.subarray(saved.length - 128)).toStrictEqual(v1Before);
      const reopened = await tl.open(new Uint8Array(saved), { partial: false });
      const composer = reopened.getProperty("COMPOSER");
      reopened.dispose();
      expect(composer).toStrictEqual(["Only V2"]);
    } finally {
      await rm(path).catch(() => {});
    }
  });

  it("[emscripten] refuses a moved source loudly and touches nothing", async () => {
    const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
    const path = await createTempFile(".mp3");
    const moved = `${path}.moved.mp3`;
    const original = await bytesAt(MP3);
    await writeFile(path, original);
    try {
      const file = await tl.open(path, WINDOWS);
      try {
        file.tag().setTitle("Never Written");
        await rename(path, moved);
        await expectRejects(
          () => file.saveToFile(),
          FileOperationError,
          "changed since it was opened",
        );
        expect(
          file.isValid(),
          "a failure before rendering keeps the live handle coherent",
        ).toStrictEqual(true);
        expect(file.tag().title).toStrictEqual("Never Written");
      } finally {
        file.dispose();
      }
      expect(await bytesAt(moved)).toStrictEqual(original);
      await expectRejects(() => stat(path), Error);
    } finally {
      await rm(moved).catch(() => {});
      await rm(path).catch(() => {});
    }
  });
});

describe("partial journal snapshots arbitrary own keys", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] replays a __proto__ write and removal through partial saves`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = await bytesAt(FLAC);
      const work = await createTempFile(".flac");
      try {
        const partial = await tl.open(new File([source], "a.flac"), WINDOWS);
        try {
          expectThrows(
            () => partial.getFileBuffer(),
            FileOperationError,
            "partially loaded",
          );
          partial.setProperties({ ["__proto__"]: ["first"] });
          await partial.saveToFile(work);
        } finally {
          partial.dispose();
        }

        const afterWrite = await tl.open(new Uint8Array(await readFile(work)), {
          partial: false,
        });
        try {
          expect(afterWrite.getProperty("__proto__")).toStrictEqual(["first"]);
        } finally {
          afterWrite.dispose();
        }

        const removal = await tl.open(
          new File([new Uint8Array(await readFile(work))], "b.flac"),
          WINDOWS,
        );
        try {
          removal.setProperties({ ["__proto__"]: [] });
          await removal.saveToFile(work);
        } finally {
          removal.dispose();
        }

        const afterRemove = await tl.open(
          new Uint8Array(await readFile(work)),
          { partial: false },
        );
        try {
          expect(afterRemove.getProperty("__proto__")).toBeUndefined();
        } finally {
          afterRemove.dispose();
        }
      } finally {
        await rm(work).catch(() => {});
      }
    });
  }
});

// --- MP3 seed helpers -------------------------------------------------------

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function synchsafe(value: number): Uint8Array {
  return new Uint8Array([
    (value >> 21) & 0x7f,
    (value >> 14) & 0x7f,
    (value >> 7) & 0x7f,
    value & 0x7f,
  ]);
}

function textFrame(id: string, value: string): Uint8Array {
  const body = cat(new Uint8Array([3]), new TextEncoder().encode(value));
  return cat(
    new TextEncoder().encode(id),
    synchsafe(body.length),
    new Uint8Array(2),
    body,
  );
}

function apeText(key: string, value: string): Uint8Array {
  const encoded = new TextEncoder().encode(value);
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, encoded.length, true);
  return cat(head, new TextEncoder().encode(key), new Uint8Array([0]), encoded);
}

function apev2Tag(items: Uint8Array[]): Uint8Array {
  const body = cat(...items);
  const footer = new Uint8Array(32);
  footer.set(new TextEncoder().encode("APETAGEX"), 0);
  const view = new DataView(footer.buffer);
  view.setUint32(8, 2000, true);
  view.setUint32(12, body.length + 32, true);
  view.setUint32(16, items.length, true);
  return cat(body, footer);
}

function id3v1Tag(): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(new TextEncoder().encode("TAG"), 0);
  tag.set(new TextEncoder().encode("V1 Title"), 3);
  tag.set(new TextEncoder().encode("V1 Artist"), 33);
  tag[127] = 17;
  return tag;
}

/** The MP3 fixture's audio, reseeded with ID3v2, APEv2 and ID3v1 tags. */
async function mp3WithApeAndId3v1(): Promise<Uint8Array> {
  const plain = await bytesAt(MP3);
  const tagSize =
    (plain[6] << 21) | (plain[7] << 14) | (plain[8] << 7) | plain[9];
  const audio = plain.subarray(10 + tagSize);
  return cat(
    new TextEncoder().encode("ID3"),
    new Uint8Array([4, 0, 0]),
    synchsafe(textFrame("TIT2", "V2 Title").length),
    textFrame("TIT2", "V2 Title"),
    audio,
    apev2Tag([apeText("ARTIST", "Ape Artist")]),
    id3v1Tag(),
  );
}

/** The APEv2 tag region (items + footer) at the end, before any ID3v1 block. */
function apeTagBytes(bytes: Uint8Array): Uint8Array {
  const end = bytes.length - 128;
  if (String.fromCharCode(...bytes.subarray(end, end + 3)) !== "TAG") {
    throw new Error("fixture has no ID3v1 block");
  }
  const footer = bytes.subarray(end - 32, end);
  if (new TextDecoder().decode(footer.subarray(0, 8)) !== "APETAGEX") {
    throw new Error("fixture has no APEv2 footer");
  }
  const size =
    footer[12] | (footer[13] << 8) | (footer[14] << 16) | (footer[15] << 24);
  return bytes.subarray(end - size, end);
}
