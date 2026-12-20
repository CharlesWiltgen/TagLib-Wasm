/**
 * Round-11 ownership and transport regressions:
 *
 *  1. A mixed property map on a partial handle journals only the accepted
 *     subset, so a suppressed key is never replayed after settlement.
 *  2. A rejected MP4 freeform-list write leaves every existing atom unchanged
 *     and enforces one explicit 1 MiB value limit on both backends.
 *  3. Raw DATE writes leave an omitted YEAR field untouched; typed date edits
 *     canonicalize the legacy fallback (Xiph YEAR, ID3v2 TXXX:YEAR).
 *  4. An opaque/encrypted ID3v2 frame cannot be preserved by TagLib's render:
 *     an ID3v2.4 tag keeps its bytes, the upgrade of an ID3v2.3 tag is refused
 *     before writing, and an unreadable COMM is never deleted by a write that
 *     cannot identify its description.
 *  5. MP4 partial eligibility requires the whole top-level atom walk to be
 *     observable through the windows.
 *  6. MP4 rating collection and replacement share one representation set and
 *     skip invalid text instead of fabricating a zero rating.
 *  7. Physical ID3v1 presence survives save even when every populated field
 *     is unreadable to typed accessors, while an explicit clear still strips.
 *  8. WASI raw property transport is lossless: no key/value length cap and no
 *     boolean collapse.
 */

import { afterAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FileOperationError, MetadataError } from "../src/errors.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import {
  cleanupTempFiles,
  createTempFile,
  patchFlacComments,
} from "./test-utils.ts";
import { clearTags, writeTagsBatch } from "../src/simple/index.ts";
import { mergeTagUpdates, readExtendedTag } from "../src/utils/tag-mapping.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
const enc = new TextEncoder();
const decLatin1 = new TextDecoder("latin1");

afterAll(cleanupTempFiles);

// --- byte helpers -----------------------------------------------------------

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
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

function frame(id: string, body: Uint8Array, flags = [0, 0]): Uint8Array {
  return cat(
    enc.encode(id),
    synchsafe(body.length),
    new Uint8Array(flags),
    body,
  );
}

function fieldsFrame(id: string, fields: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([3])];
  fields.forEach((field, index) => {
    if (index > 0) parts.push(new Uint8Array([0]));
    parts.push(enc.encode(field));
  });
  return frame(id, cat(...parts));
}

function textFrame(id: string, value: string): Uint8Array {
  return fieldsFrame(id, [value]);
}

function id3v2Tag(frames: Uint8Array[]): Uint8Array {
  const body = cat(...frames);
  return cat(
    enc.encode("ID3"),
    new Uint8Array([4, 0, 0]),
    synchsafe(body.length),
    body,
  );
}

interface Id3v1Fields {
  title?: string;
  artist?: string;
  album?: string;
  year?: string;
  comment?: string;
  genre?: number;
  track?: number;
}

function id3v1Tag(fields: Id3v1Fields): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(enc.encode("TAG"), 0);
  const put = (offset: number, width: number, value: string | undefined) => {
    if (value !== undefined) {
      tag.set(enc.encode(value).subarray(0, width), offset);
    }
  };
  put(3, 30, fields.title);
  put(33, 30, fields.artist);
  put(63, 30, fields.album);
  put(93, 4, fields.year);
  put(97, 28, fields.comment);
  if (fields.track !== undefined) tag[126] = fields.track;
  tag[127] = fields.genre ?? 255;
  return tag;
}

async function mp3With(seed: {
  readonly id3v2?: Uint8Array[];
  readonly id3v1?: Id3v1Fields;
}): Promise<Uint8Array> {
  const plain = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const tagSize =
    (plain[6] << 21) | (plain[7] << 14) | (plain[8] << 7) | plain[9];
  let audio = plain.subarray(10 + tagSize);
  if (
    decLatin1.decode(audio.subarray(audio.length - 128, audio.length - 125)) ===
    "TAG"
  ) {
    audio = audio.subarray(0, audio.length - 128);
  }
  return cat(
    seed.id3v2 === undefined ? new Uint8Array(0) : id3v2Tag(seed.id3v2),
    audio,
    seed.id3v1 === undefined ? new Uint8Array(0) : id3v1Tag(seed.id3v1),
  );
}

/** The WAV fixture with its `id3 ` chunk replaced by one holding \a frames. */
async function wavWithId3v2(frames: Uint8Array[]): Promise<Uint8Array> {
  const fixture = new Uint8Array(await readFile(FIXTURE_PATH.wav));
  const view = new DataView(fixture.buffer, fixture.byteOffset);
  const chunks: Uint8Array[] = [fixture.subarray(0, 12)];
  for (let o = 12; o + 8 <= fixture.length;) {
    const size = view.getUint32(o + 4, true);
    const end = Math.min(fixture.length, o + 8 + size + (size % 2));
    const id = decLatin1.decode(fixture.subarray(o, o + 4));
    if (id !== "id3 " && id !== "ID3 ") chunks.push(fixture.subarray(o, end));
    o = end;
  }
  const wav = cat(...chunks);
  const tag = id3v2Tag(frames);
  const pad = tag.length % 2 === 0 ? new Uint8Array(0) : new Uint8Array(1);
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, tag.length, true);
  const out = cat(wav, enc.encode("id3 "), size, tag, pad);
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  return out;
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    let hit = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        hit = false;
        break;
      }
    }
    if (hit) return true;
  }
  return false;
}

function id3v1AtEnd(bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length < 128) return undefined;
  const block = bytes.subarray(bytes.length - 128);
  return decLatin1.decode(block.subarray(0, 3)) === "TAG" ? block : undefined;
}

/** Decode a single null-terminated field of a UTF-8/Latin-1 text frame body. */
function frameFields(data: Uint8Array): string[] {
  const encoding = data[0];
  const body = data.subarray(1);
  const fields: string[] = [];
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === 0) {
      fields.push(
        encoding === 0
          ? decLatin1.decode(body.subarray(start, i))
          : new TextDecoder().decode(body.subarray(start, i)),
      );
      start = i + 1;
    }
  }
  const tail = body.subarray(start);
  if (tail.length > 0) {
    fields.push(
      encoding === 0 ? decLatin1.decode(tail) : new TextDecoder().decode(tail),
    );
  }
  return fields;
}

async function flacWithDateAndYear(): Promise<Uint8Array> {
  const base = new Uint8Array(await readFile(FIXTURE_PATH.flac));
  return patchFlacComments(
    base,
    [
      ["DATE", "2024"],
      ["YEAR", "1986"],
    ],
    ["DATE", "YEAR"],
  );
}

// --- 1. accepted-subset partial journal -------------------------------------

describe("partial journal records the accepted mutation subset", () => {
  for (const backend of BACKENDS) {
    // Slice 0c retired raw-frame ownership: a later write to the same ID
    // wins, so both keys of a property map made during an in-flight save
    // apply after settlement and reach the next save.
    it(`[${backend}] a property map during a save applies every key after settlement`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const bytes = await mp3With({ id3v2: [textFrame("TIT2", "Song")] });
      const dst = await createTempFile(".mp3");
      const dst2 = await createTempFile(".mp3");
      const file = await tl.open(
        new File([Uint8Array.from(bytes)], "src.mp3"),
        { partial: true, maxHeaderSize: 4096, maxFooterSize: 1024 },
      );
      try {
        const rawBody = fieldsFrame("TCOM", ["Raw Composer"]).subarray(10);
        file.setId3v2Frames("TCOM", [rawBody]);
        const pending = file.saveToFile(dst);
        file.setProperties({ COMPOSER: [], ALBUM: ["New album"] });
        await pending;

        expect(
          file.getId3v2Frames("TCOM").length,
          `${backend}: the COMPOSER clear was lost at settlement`,
        ).toStrictEqual(0);
        expect(
          file.getProperty("ALBUM"),
          `${backend}: accepted ALBUM was applied`,
        ).toStrictEqual(["New album"]);

        await file.saveToFile(dst2);
      } finally {
        file.dispose();
      }
      try {
        const reopened = await tl.open(await readFile(dst2), {
          partial: false,
        });
        try {
          expect(
            reopened.getId3v2Frames("TCOM").length,
            `${backend}: the next save lost the COMPOSER clear`,
          ).toStrictEqual(0);
          expect(reopened.getProperty("ALBUM")).toStrictEqual(["New album"]);
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dst).catch(() => {});
        await rm(dst2).catch(() => {});
      }
    });
  }
});

// --- 2. rejected MP4 freeform-list write ------------------------------------

describe("MP4 freeform-list writes are atomic", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a rejected list with a >1 MiB value leaves existing atoms intact`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const APPLE = "com.apple.iTunes";
      const seeder = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let seeded: Uint8Array;
      try {
        seeder.setMP4FreeformItems([
          { mean: APPLE, name: "KEEP", type: "utf8", value: "A" },
        ]);
        expect(seeder.save(), `${backend}: seed save`).toStrictEqual(true);
        seeded = seeder.getFileBuffer();
      } finally {
        seeder.dispose();
      }
      const file = await tl.open(seeded);
      let saved: Uint8Array;
      try {
        expectThrows(
          () =>
            file.setMP4FreeformItems([
              {
                mean: APPLE,
                name: "HUGE",
                type: "implicit",
                value: new Uint8Array(1_048_577),
              },
            ]),
          MetadataError,
          "1 MiB",
        );
        expect(
          file.getMP4FreeformItems().map((item) => item.name),
          `${backend}: rejected list must not remove the existing atom`,
        ).toStrictEqual(["KEEP"]);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getMP4FreeformItems().map((item) => item.name),
          `${backend}: existing atom persisted after the rejected write`,
        ).toStrictEqual(["KEEP"]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

// --- 3. raw DATE vs typed date canonicalization -----------------------------

describe("raw DATE writes preserve an omitted YEAR", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] setProperties({ DATE }) leaves YEAR untouched on FLAC`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(await flacWithDateAndYear());
      let saved: Uint8Array;
      try {
        file.setProperties({ DATE: ["2025"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(reopened.getProperty("DATE")).toStrictEqual(["2025"]);
        expect(
          reopened.getProperty("YEAR"),
          `${backend}: raw DATE write must not erase omitted YEAR`,
        ).toStrictEqual(["1986"]);
      } finally {
        reopened.dispose();
      }
    });
  }

  it("writeTagsBatch raw properties leave an omitted YEAR untouched on FLAC", async () => {
    const path = await createTempFile(".flac");
    await writeFile(path, await flacWithDateAndYear());
    try {
      const result = await writeTagsBatch(
        [{ path, properties: { DATE: ["2025"] } }],
        { concurrency: 1 },
      );
      expect(result.items[0]?.status).toStrictEqual("ok");
      const tl = await TagLib.initialize();
      const reopened = await tl.open(new Uint8Array(await readFile(path)));
      try {
        expect(reopened.getProperty("DATE")).toStrictEqual(["2025"]);
        expect(
          reopened.getProperty("YEAR"),
          "raw batch properties must not erase omitted YEAR",
        ).toStrictEqual(["1986"]);
      } finally {
        reopened.dispose();
      }
    } finally {
      await rm(path).catch(() => {});
    }
  });
});

describe("typed date edits canonicalize the legacy YEAR fallback", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] tag().setDate removes standalone TXXX:YEAR on MP3`, async () => {
      const seed = await mp3With({
        id3v2: [
          textFrame("TIT2", "Song"),
          fieldsFrame("TXXX", ["YEAR", "1986"]),
        ],
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setDate("2025");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(reopened.getProperty("DATE")).toStrictEqual(["2025"]);
        expect(reopened.getProperty("YEAR")).toBeUndefined();
        const txxx = reopened
          .getId3v2Frames("TXXX")
          .map((entry) => frameFields(entry.data));
        expect(
          txxx.some((fields) => fields[0] === "YEAR"),
          `${backend}: standalone TXXX:YEAR canonicalized away`,
        ).toStrictEqual(false);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] mergeTagUpdates({ date }) removes standalone TXXX:YEAR on MP3`, async () => {
      const seed = await mp3With({
        id3v2: [
          textFrame("TIT2", "Song"),
          fieldsFrame("TXXX", ["YEAR", "1986"]),
        ],
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        mergeTagUpdates(file, { date: "2025" });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(reopened.getProperty("DATE")).toStrictEqual(["2025"]);
        expect(reopened.getProperty("YEAR")).toBeUndefined();
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] tag().setYear removes standalone TXXX:YEAR on MP3`, async () => {
      const seed = await mp3With({
        id3v2: [
          textFrame("TIT2", "Song"),
          fieldsFrame("TXXX", ["YEAR", "1986"]),
        ],
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setYear(2025);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(reopened.getProperty("DATE")).toStrictEqual(["2025"]);
        expect(reopened.getProperty("YEAR")).toBeUndefined();
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] tag().setDate removes Xiph YEAR on FLAC`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const apply of [(file: AudioFile) => file.tag().setDate("2025")]) {
        const file = await tl.open(await flacWithDateAndYear());
        let saved: Uint8Array;
        try {
          apply(file);
          expect(file.save(), `${backend}: save`).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect(reopened.getProperty("DATE")).toStrictEqual(["2025"]);
          expect(
            reopened.getProperty("YEAR"),
            `${backend}: typed date edit must canonicalize legacy YEAR`,
          ).toBeUndefined();
        } finally {
          reopened.dispose();
        }
      }
    });

    it(`[${backend}] mergeTagUpdates({ date }) removes Xiph YEAR on FLAC`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const apply of [
        (file: AudioFile) => mergeTagUpdates(file, { date: "2025" }),
      ]) {
        const file = await tl.open(await flacWithDateAndYear());
        let saved: Uint8Array;
        try {
          apply(file);
          expect(file.save(), `${backend}: save`).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect(reopened.getProperty("DATE")).toStrictEqual(["2025"]);
          expect(
            reopened.getProperty("YEAR"),
            `${backend}: typed date edit must canonicalize legacy YEAR`,
          ).toBeUndefined();
        } finally {
          reopened.dispose();
        }
      }
    });
  }
});

// --- 4. encrypted / opaque ID3v2 frames -------------------------------------

describe("opaque ID3v2 frames are never silently degraded", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a grouped frame keeps its group and bytes`, async () => {
      // v2.4 grouping flag; the group byte (0x07) precedes the text, and
      // TagLib reads it as content, so a render would make it part of TIT2.
      const grouped = cat(new Uint8Array([0x07, 0x03]), enc.encode("Grouped"));
      const stored = frame("TIT2", grouped, [0x00, 0x40]);
      const seed = await mp3With({ id3v2: [stored] });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      try {
        file.setProperty("album", "Edited");
        expect(file.save()).toStrictEqual(true);
        expect(containsBytes(file.getFileBuffer(), stored)).toStrictEqual(true);
        expect(file.getProperty("album")).toStrictEqual(["Edited"]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] WAV: an encrypted frame keeps its bytes until it is removed`, async () => {
      const encryptedBody = new Uint8Array([0x01, 0xaa, 0xbb]);
      const encrypted = frame("TIT2", encryptedBody, [0x00, 0x04]);
      const seed = await wavWithId3v2([
        encrypted,
        fieldsFrame("TCOM", ["Comp"]),
      ]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperty("album", "Edited");
        expect(file.save()).toStrictEqual(true);
        expect(containsBytes(file.getFileBuffer(), encrypted)).toStrictEqual(
          true,
        );
        file.removeId3v2Frames("TIT2");
        expect(file.save(), `${backend}: save after removal`).toStrictEqual(
          true,
        );
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          {
            tit2: reopened.getId3v2Frames("TIT2"),
            composer: reopened.getProperty("COMPOSER"),
          },
          `${backend}: the encrypted frame is gone, the rest kept`,
        ).toStrictEqual({ tit2: [], composer: ["Comp"] });
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] an upgrade to ID3v2.4 with an encrypted frame is refused`, async () => {
      const encryptedBody = new Uint8Array([0x01, 0xaa, 0xbb]);
      const seed = await mp3With({
        id3v2: [frame("TIT2", encryptedBody, [0x00, 0x40])],
      });
      // These sizes are the same in ID3v2.3.
      seed[3] = 3;
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      try {
        file.setProperties({ COMPOSER: ["Comp"] });
        expect(file.getId3v2Frames("TIT2").length).toStrictEqual(1);
        expect(file.getId3v2Frames("TIT2")[0].data).toStrictEqual(
          encryptedBody,
        );
        expectThrows(
          () => file.save(),
          FileOperationError,
          "cannot be preserved",
        );
        expect(
          file.isValid(),
          `${backend}: a refused save keeps the live handle valid`,
        ).toStrictEqual(true);
        expect(
          containsBytes(file.getFileBuffer(), encryptedBody),
          `${backend}: refused save wrote nothing`,
        ).toStrictEqual(true);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] COMMENT-backed writes do not delete an unidentifiable encrypted COMM`, async () => {
      const encryptedBody = new Uint8Array([0x01, 0xaa, 0xbb]);
      const seed = await mp3With({
        id3v2: [
          textFrame("TIT2", "Song"),
          frame("COMM", encryptedBody, [0x00, 0x04]),
        ],
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const key of ["COMMENT", "COMMENT:FOO"]) {
        const file = await tl.open(seed);
        try {
          file.setProperties({ [key]: ["new text"] });
          const comms = file.getId3v2Frames("COMM");
          expect(
            comms.some((entry) => {
              if (entry.data.length !== encryptedBody.length) return false;
              return entry.data.every((b, i) => b === encryptedBody[i]);
            }),
            `${backend}: write to ${key} deleted an unidentified encrypted COMM`,
          ).toStrictEqual(true);
        } finally {
          file.dispose();
        }
      }
    });
  }
});

// --- 5. MP4 rating representation set and invalid text ----------------------

describe("MP4 rating representations are shared and invalid text is skipped", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] setRatings([]) clears rate and lowercase rating atoms`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const atom of ["rate", "----:com.apple.iTunes:rating"]) {
        const file = await tl.open(
          new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
        );
        let saved: Uint8Array;
        try {
          file.setMP4Item(atom, "0.8");
          expect(
            file.getRatings()[0]?.rating,
            `${backend}: ${atom} must be readable as a rating`,
          ).toStrictEqual(0.8);
          file.setRatings([]);
          expect(
            file.getRatings(),
            `${backend}: clear must remove ${atom}`,
          ).toStrictEqual([]);
          expect(file.save(), `${backend}: save`).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect(
            reopened.getRatings(),
            `${backend}: ${atom} survived setRatings([])`,
          ).toStrictEqual([]);
          expect(
            reopened.getMP4Item(atom),
            `${backend}: ${atom} atom still on disk`,
          ).toBeUndefined();
        } finally {
          reopened.dispose();
        }
      }
    });

    it(`[${backend}] invalid RATING text yields no rating and does not hide a valid representation`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const invalidOnly = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        invalidOnly.setMP4Item("----:com.apple.iTunes:RATING", "not-a-number");
        expect(
          invalidOnly.getRatings(),
          `${backend}: invalid text must be skipped, not reported as zero`,
        ).toStrictEqual([]);
      } finally {
        invalidOnly.dispose();
      }

      const withFallback = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let saved: Uint8Array;
      try {
        withFallback.setMP4Item("rate", "0.7");
        withFallback.setMP4Item("----:com.apple.iTunes:RATING", "not-a-number");
        expect(
          withFallback.getRatings().map((entry) => entry.rating),
          `${backend}: invalid higher-priority atom must not hide rate`,
        ).toStrictEqual([0.7]);
        expect(
          withFallback.save(),
          `${backend}: save fallback case`,
        ).toStrictEqual(true);
        saved = withFallback.getFileBuffer();
      } finally {
        withFallback.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getRatings().map((entry) => entry.rating),
          `${backend}: same after save/reopen`,
        ).toStrictEqual([0.7]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

// --- 6. physical ID3v1 presence through save --------------------------------

describe("physical ID3v1 presence survives save", () => {
  // clearTags names its keys from properties(), which cannot name a genre
  // byte of 250 or a year of "????"; it must remove such a footer anyway,
  // now that property writes touch only the keys they name. Simple API,
  // default backend.
  for (const id3v1 of [{ genre: 250 }, { year: "????" }]) {
    it(`clearTags removes a footer whose only field is ${JSON.stringify(id3v1)}`, async () => {
      const seed = await mp3With({
        id3v2: [fieldsFrame("TCOM", ["Comp"])],
        id3v1,
      });
      expect(id3v1AtEnd(await clearTags(seed))).toBeUndefined();
    });
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] a footer whose only field is genre 250 survives an unrelated save`, async () => {
      const seed = await mp3With({
        id3v2: [fieldsFrame("TCOM", ["Comp"])],
        id3v1: { genre: 250 },
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ COMPOSER: ["New Comp"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const block = id3v1AtEnd(saved);
      expect(block, `${backend}: ID3v1 footer was stripped`).toBeDefined();
      expect(block![127], `${backend}: genre byte survives`).toStrictEqual(250);
    });

    it(`[${backend}] a footer whose only field is a nonnumeric year survives an unrelated save`, async () => {
      const seed = await mp3With({
        id3v2: [fieldsFrame("TCOM", ["Comp"])],
        id3v1: { year: "19??" },
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ COMPOSER: ["New Comp"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const block = id3v1AtEnd(saved);
      expect(block, `${backend}: ID3v1 footer was stripped`).toBeDefined();
      expect(
        decLatin1.decode(block!.subarray(93, 97)),
        `${backend}: year bytes survive`,
      ).toStrictEqual("19??");
    });

    // The save-time half: TagLib drops a tag isEmpty() reports empty, and
    // its getters read genre 250 and year "????" as nothing.
    for (const id3v1 of [{ genre: 250 }, { year: "????" }]) {
      it(`[${backend}] an unrelated edit keeps a footer whose only field is ${JSON.stringify(id3v1)}`, async () => {
        const seed = await mp3With({
          id3v2: [fieldsFrame("TCOM", ["Comp"])],
          id3v1,
        });
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed);
        let saved: Uint8Array;
        try {
          file.setProperty("composer", "Edited");
          expect(file.save(), `${backend}: save`).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        expect(
          id3v1AtEnd(saved),
          `${backend}: the ID3v1 footer is byte-identical`,
        ).toStrictEqual(seed.subarray(seed.length - 128));
      });
    }

    it(`[${backend}] an explicit genre clear still strips the footer`, async () => {
      const seed = await mp3With({
        id3v2: [fieldsFrame("TCOM", ["Comp"])],
        id3v1: { genre: 250 },
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ GENRE: [] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        id3v1AtEnd(saved),
        `${backend}: explicit clear must remove the emptied footer`,
      ).toBeUndefined();
    });
  }
});

// --- 7. WASI raw property transport -----------------------------------------

describe("raw property transport is lossless on both backends", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a 256-character Xiph key round-trips`, async () => {
      const longKey = "K".repeat(256);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      let saved: Uint8Array;
      try {
        file.setProperties({ [longKey]: ["value"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getProperty(longKey),
          `${backend}: long property key lost`,
        ).toStrictEqual(["value"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] FLAC COMPILATION keeps every raw value and spelling`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeder = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      let multi: Uint8Array;
      try {
        seeder.setProperties({ COMPILATION: ["1", "0"] });
        expect(seeder.save(), `${backend}: multi save`).toStrictEqual(true);
        multi = seeder.getFileBuffer();
      } finally {
        seeder.dispose();
      }
      const reopened = await tl.open(multi);
      try {
        expect(
          reopened.getProperty("COMPILATION"),
          `${backend}: boolean list collapsed`,
        ).toStrictEqual(["1", "0"]);
      } finally {
        reopened.dispose();
      }

      const literal = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      let literalSaved: Uint8Array;
      try {
        literal.setProperty("COMPILATION", "true");
        expect(literal.save(), `${backend}: literal save`).toStrictEqual(true);
        literalSaved = literal.getFileBuffer();
      } finally {
        literal.dispose();
      }
      const reopenedLiteral = await tl.open(literalSaved);
      try {
        expect(
          reopenedLiteral.getProperty("COMPILATION"),
          `${backend}: raw spelling was rewritten`,
        ).toStrictEqual(["true"]);
        expect(readExtendedTag(reopenedLiteral).compilation).toStrictEqual(
          true,
        );
      } finally {
        reopenedLiteral.dispose();
      }
    });
  }
});
