/**
 * Round-9 ownership regressions:
 *
 *  1. MP4 property writes never target a foreign freeform namespace.
 *  2. Partial-save settlement resets per-generation ID3v1 mutation state.
 *  3. A total-only ID3v2 write keeps an existing TXXX pair numerator.
 *  4. Raw ID3v2 frame ownership is explicit and applies at every mutation
 *     boundary; parsed encrypted frames are not raw writes.
 *  5. An ID3v1 owner applies only the named fields, never a whole-map replace.
 *  6. A typed disc-number edit keeps the existing disc denominator.
 *  7. Ratings conversion and application are shared across both backends.
 *  8. MP4 freeform key writes enforce the typed `----:mean:name` grammar.
 */

import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FileOperationError, MetadataError } from "../src/errors.ts";
import { mergeTagUpdates } from "../src/utils/tag-mapping.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const enc = new TextEncoder();
const decLatin1 = new TextDecoder("latin1");
const decUtf8 = new TextDecoder("utf-8");
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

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

function apeText(key: string, value: string): Uint8Array {
  const encoded = enc.encode(value);
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, encoded.length, true);
  return cat(head, enc.encode(key), new Uint8Array([0]), encoded);
}

function apev2Tag(items: Uint8Array[]): Uint8Array {
  const body = cat(...items);
  const footer = new Uint8Array(32);
  footer.set(enc.encode("APETAGEX"), 0);
  const view = new DataView(footer.buffer);
  view.setUint32(8, 2000, true);
  view.setUint32(12, body.length + 32, true);
  view.setUint32(16, items.length, true);
  return cat(body, footer);
}

interface Id3v1Fields {
  title?: string;
  artist?: string;
  album?: string;
  year?: string;
  comment?: string;
  comment30?: string;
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
  put(97, 30, fields.comment30);
  if (fields.track !== undefined) tag[126] = fields.track;
  tag[127] = fields.genre ?? 255;
  return tag;
}

function id3v1AtEnd(bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length < 128) return undefined;
  const block = bytes.subarray(bytes.length - 128);
  return decLatin1.decode(block.subarray(0, 3)) === "TAG" ? block : undefined;
}

function id3v1Field(
  block: Uint8Array | undefined,
  offset: number,
  width: number,
): string {
  if (block === undefined) return "";
  const raw = block.subarray(offset, offset + width);
  const nul = raw.indexOf(0);
  return decLatin1.decode(nul === -1 ? raw : raw.subarray(0, nul));
}

async function mp3With(seed: {
  readonly id3v2?: Uint8Array[];
  readonly ape?: Uint8Array[];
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
    seed.ape === undefined ? new Uint8Array(0) : apev2Tag(seed.ape),
    seed.id3v1 === undefined ? new Uint8Array(0) : id3v1Tag(seed.id3v1),
  );
}

/** A VBR fixture that carries a Xing header (partial-eligible MPEG). */
async function xingMp3With(seed: {
  readonly id3v2: Uint8Array[];
  readonly id3v1: Id3v1Fields;
}): Promise<Uint8Array> {
  const audio = new Uint8Array(
    await readFile("tests/test-files/mp3/bitrate-mode/vbr-lame.mp3"),
  );
  return cat(id3v2Tag(seed.id3v2), audio, id3v1Tag(seed.id3v1));
}

/** Decode a rendered UTF-8/Latin-1 text frame's single field. */
function frameText(file: AudioFile, id: string): string | undefined {
  const frames = file.getId3v2Frames(id);
  if (frames.length === 0) return undefined;
  const body = frames[0].data;
  const encoding = body[0];
  if (encoding !== 0 && encoding !== 3) {
    throw new Error(`unexpected text encoding: ${encoding}`);
  }
  const text = body.subarray(1);
  const nul = text.indexOf(0);
  const raw = nul === -1 ? text : text.subarray(0, nul);
  return encoding === 0 ? decLatin1.decode(raw) : decUtf8.decode(raw);
}

// --- 1. MP4 namespace exactness --------------------------------------------

describe("MP4 destination namespace ownership", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a foreign lowercase-namespace atom is preserved beside the new Apple atom`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeder = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let seed: Uint8Array;
      try {
        seeder.setMP4FreeformItems([
          {
            mean: "com.apple.itunes",
            name: "MOOD",
            type: "utf8",
            value: "foreign",
          },
        ]);
        expect(seeder.save(), `${backend}: seed save`).toStrictEqual(true);
        seed = seeder.getFileBuffer();
      } finally {
        seeder.dispose();
      }

      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperty("MOOD", "new");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      const reopened = await tl.open(saved);
      try {
        const items = reopened
          .getMP4FreeformItems()
          .filter((item) => item.name === "MOOD")
          .map((item) => ({
            mean: item.mean,
            value: item.type === "utf8" ? item.value : undefined,
          }))
          .sort((a, b) => (a.mean < b.mean ? -1 : a.mean > b.mean ? 1 : 0));
        expect(
          items,
          `${backend}: the foreign namespace must survive and Apple's atom must be created`,
        ).toStrictEqual([
          { mean: "com.apple.iTunes", value: "new" },
          { mean: "com.apple.itunes", value: "foreign" },
        ]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

// --- 2. Embind generation reset --------------------------------------------

describe("partial-save settlement resets per-generation mutation state", () => {
  for (const backend of BACKENDS) {
    // Emscripten was the defect (same native handle reloaded through
    // loadFromBuffer); WASI opens a fresh handle on load and is the baseline.
    it(`[${backend}] a stale comment edit does not disable v1.0 comment restore on the next save`, async () => {
      const comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
      const seed = await xingMp3With({
        id3v2: [textFrame("TIT2", "Old Title")],
        id3v1: { title: "Old Title", comment30, genre: 17 },
      });
      const dir = await mkdtemp(join(tmpdir(), "taglib-round9-"));
      try {
        const dst = join(dir, "saved-as.mp3");
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(
          new File([new Uint8Array(seed)], "src.mp3"),
          {
            partial: true,
            maxHeaderSize: 2048,
            maxFooterSize: 1024,
          },
        );
        let finalBytes: Uint8Array;
        try {
          expectThrows(
            () => file.getFileBuffer(),
            FileOperationError,
            "partially loaded",
          );
          file.tag().setComment("New v2 comment");
          // Save-as to a different destination settles the handle onto the
          // rendered bytes through loadFromBuffer (a fresh parsed file).
          await file.saveToFile(dst, { id3v1: "keep" });
          file.tag().setTitle("Next Title");
          expect(file.save(), `${backend}: in-memory save`).toStrictEqual(true);
          finalBytes = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const block = id3v1AtEnd(finalBytes);
        expect(block, `${backend}: ID3v1 block present`).toBeDefined();
        expect(
          id3v1Field(block, 97, 30),
          `${backend}: 30-byte v1.0 comment preserved after settlement`,
        ).toStrictEqual(comment30);
      } finally {
        await rm(dir, { force: true, recursive: true });
      }
    });
  }
});

// --- 3. TXXX pair numerator ------------------------------------------------

describe("ID3v2 total-only writes preserve the existing TXXX pair numerator", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] TRACKTOTAL resolves TXXX:TRACKNUMBER`, async () => {
      const seed = await mp3With({
        id3v2: [
          fieldsFrame("TXXX", ["TRACKNUMBER", "7"]),
          textFrame("TIT2", "Song"),
        ],
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ TRACKTOTAL: ["12"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          frameText(reopened, "TRCK"),
          `${backend}: TXXX numerator carried into TRCK`,
        ).toStrictEqual("7/12");
        expect(
          reopened.getId3v2Frames("TXXX").length,
          `${backend}: superseded TXXX removed`,
        ).toStrictEqual(0);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] DISCTOTAL resolves TXXX:DISCNUMBER`, async () => {
      const seed = await mp3With({
        id3v2: [
          fieldsFrame("TXXX", ["DISCNUMBER", "2"]),
          textFrame("TIT2", "Song"),
        ],
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ DISCTOTAL: ["5"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          frameText(reopened, "TPOS"),
          `${backend}: TXXX disc numerator carried into TPOS`,
        ).toStrictEqual("2/5");
        expect(
          reopened.getId3v2Frames("TXXX").length,
          `${backend}: superseded TXXX removed`,
        ).toStrictEqual(0);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] an explicit TXXX zero wins over an ID3v1 track fallback`, async () => {
      const seed = await mp3With({
        id3v2: [
          fieldsFrame("TXXX", ["TRACKNUMBER", "0"]),
          textFrame("TIT2", "Song"),
        ],
        id3v1: { title: "Song", track: 7, genre: 17 },
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ TRACKTOTAL: ["12"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          frameText(reopened, "TRCK"),
          `${backend}: explicit TXXX zero must not fall back to ID3v1`,
        ).toStrictEqual("0/12");
      } finally {
        reopened.dispose();
      }
    });
  }
});

// --- 4. Raw ID3v2 frame precedence -----------------------------------------

describe("explicit raw ID3v2 frame ownership", () => {
  for (const backend of BACKENDS) {
    // Slice 0c retired raw-frame ownership: a later ratings clear wins over a
    // raw POPM, as a later property write wins over a raw text frame.
    it(`[${backend}] a later setRatings([]) removes a raw POPM`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      // POPM body: Latin-1 email + NUL + rating byte + 4-byte counter.
      const popm = new Uint8Array([
        0x61, 0x40, 0x62, 0x00, 0x80, 0x00, 0x00, 0x00, 0x01,
      ]);
      let out: Uint8Array;
      try {
        file.setId3v2Frames("POPM", [popm]);
        file.setRatings([]);
        expect(
          file.getId3v2Frames("POPM"),
          `${backend}: the ratings clear removed the live raw POPM`,
        ).toStrictEqual([]);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        out = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(out);
      try {
        expect(
          reopened.getId3v2Frames("POPM"),
          `${backend}: no POPM saved`,
        ).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    });

    // Slice 0c retired raw-frame ownership: a later write to the same ID wins.
    it(`[${backend}] a later setProperties({ COMPOSER }) replaces a raw TCOM`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      const raw = fieldsFrame("TCOM", ["Raw Composer"]);
      const body = raw.subarray(10);
      let out: Uint8Array;
      try {
        file.setId3v2Frames("TCOM", [body]);
        file.setProperties({ COMPOSER: ["different"] });
        expect(
          file.getId3v2Frames("TCOM").length,
          `${backend}: typed write added a second TCOM`,
        ).toStrictEqual(1);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        out = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(out);
      try {
        const frames = reopened.getId3v2Frames("TCOM");
        expect(frames.length, `${backend}: single TCOM`).toStrictEqual(1);
        expect(
          frameText(reopened, "TCOM"),
          `${backend}: the later property write`,
        ).toStrictEqual("different");
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] a parsed encrypted TIT2 does not block an explicit clear`, async () => {
      // ID3v2.4 frame format flag 0x04 marks encryption; TagLib keeps such a
      // frame as an UnknownFrame, which is NOT a pending raw write.
      const encrypted = frame(
        "TIT2",
        new Uint8Array([0x01, 0xaa, 0xbb]),
        [0x00, 0x04],
      );
      const seed = await mp3With({ id3v2: [encrypted] });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let out: Uint8Array;
      try {
        expect(
          file.getId3v2Frames("TIT2").length,
          `${backend}: seed parsed as a frame`,
        ).toStrictEqual(1);
        // The title reads "", so this is also what a write-back looks like, and
        // is no edit (ADR-012).
        file.tag().setTitle("");
        expect(
          file.getId3v2Frames("TIT2").length,
          `${backend}: a write-back keeps the frame`,
        ).toStrictEqual(1);
        file.setProperty("title", "");
        expect(
          file.getId3v2Frames("TIT2").length,
          `${backend}: explicit clear removed the non-raw frame`,
        ).toStrictEqual(0);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        out = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(out);
      try {
        expect(
          reopened.getId3v2Frames("TIT2").length,
          `${backend}: cleared TIT2 stays gone after save`,
        ).toStrictEqual(0);
        expect(reopened.tag().title).toStrictEqual("");
      } finally {
        reopened.dispose();
      }
    });
  }
});

// --- 5. ID3v1 physical delta ------------------------------------------------

describe("ID3v1 owner applies only the named fields", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] an APE title write keeps ID3v1 year 19?? and genre 250 bytes`, async () => {
      const base = new Uint8Array(
        await readFile("lib/taglib/tests/data/mac-399.ape"),
      );
      const seed = cat(
        base,
        id3v1Tag({ title: "V1Title", year: "19??", genre: 250 }),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ TITLE: ["NewTitle"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const block = id3v1AtEnd(saved);
      expect(block, `${backend}: ID3v1 block present`).toBeDefined();
      expect(
        id3v1Field(block, 3, 30),
        `${backend}: ID3v1 title updated`,
      ).toStrictEqual("NewTitle");
      expect(
        decLatin1.decode(block!.subarray(93, 97)),
        `${backend}: untouched ID3v1 year bytes`,
      ).toStrictEqual("19??");
      expect(
        block![127],
        `${backend}: untouched ID3v1 genre byte`,
      ).toStrictEqual(250);
    });
  }
});

// --- 6. Typed disc denominator ---------------------------------------------

describe("typed disc-number edits keep the existing denominator", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] MP4 disk 2/5 + { discNumber: 3 } yields 3/5`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeder = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      let seed: Uint8Array;
      try {
        seeder.setProperties({ DISCNUMBER: ["2/5"] });
        expect(seeder.save(), `${backend}: seed save`).toStrictEqual(true);
        seed = seeder.getFileBuffer();
      } finally {
        seeder.dispose();
      }
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        mergeTagUpdates(file, { discNumber: 3 });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getMP4Item("disk"),
          `${backend}: MP4 disk denominator`,
        ).toStrictEqual("3/5");
        expect(reopened.properties().discNumber).toStrictEqual(["3/5"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] MP3 TPOS 2/5 + { discNumber: 3 } yields 3/5`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seeder = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      let seed: Uint8Array;
      try {
        seeder.setProperties({ DISCNUMBER: ["2/5"] });
        expect(seeder.save(), `${backend}: seed save`).toStrictEqual(true);
        seed = seeder.getFileBuffer();
      } finally {
        seeder.dispose();
      }
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        mergeTagUpdates(file, { discNumber: 3 });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          frameText(reopened, "TPOS"),
          `${backend}: MP3 TPOS denominator`,
        ).toStrictEqual("3/5");
        expect(reopened.properties().discNumber).toStrictEqual(["3/5"]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

// --- 7. Ratings parity ------------------------------------------------------

describe("ratings parity across backends", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] FLAC and Opus preserve multiple Xiph ratings`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const fixture of [FIXTURE_PATH.flac, FIXTURE_PATH.opus]) {
        const file = await tl.open(new Uint8Array(await readFile(fixture)));
        let saved: Uint8Array;
        try {
          file.setRatings([{ rating: 0.25 }, { rating: 0.75 }]);
          expect(file.save(), `${backend}/${fixture}: save`).toStrictEqual(
            true,
          );
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect(
            reopened.getRatings().map((entry) => entry.rating),
            `${backend}/${fixture}: both ratings must survive`,
          ).toStrictEqual([0.25, 0.75]);
        } finally {
          reopened.dispose();
        }
      }
    });

    it(`[${backend}] a 0.5 MP3 rating saves POPM byte 128`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      try {
        file.setRatings([{ rating: 0.5 }]);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const popm = file.getId3v2Frames("POPM");
        expect(popm.length, `${backend}: POPM frame written`).toStrictEqual(1);
        const body = popm[0].data;
        const nul = body.indexOf(0);
        expect(
          body[nul + 1],
          `${backend}: 0.5 rounds to POPM byte 128 on both backends`,
        ).toStrictEqual(128);
      } finally {
        file.dispose();
      }
    });
  }
});

// --- 8. Exact MP4 freeform key grammar -------------------------------------

describe("MP4 freeform key grammar", () => {
  const INVALID = [
    "----:vendor:name:extra",
    "----::name",
    "----:mean:",
    "----:mean",
  ] as const;

  for (const backend of BACKENDS) {
    it(`[${backend}] rejects malformed ----:mean:name keys`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        for (const key of INVALID) {
          const setError = expectThrows(
            () => file.setMP4Item(key, "v"),
            MetadataError,
          );
          expect(setError.message).toContain("----:mean:name");
          expectThrows(() => file.removeMP4Item(key), MetadataError);
        }
      } finally {
        file.dispose();
      }
    });
  }
});
