/**
 * Round-10 ownership regressions:
 *
 *  1. An encrypted/unknown ID3v2 frame is never silently degraded: an
 *     unrelated save is refused before writing, while an explicit typed write
 *     replaces the unreadable frame.
 *  2. WASI rating transport keeps every entry and a long email, rejects a
 *     negative counter atomically, and parses invalid RATING text identically
 *     to Embind.
 *  3. One MPEG duplicate policy: APEv2 precedence over ID3v1, and a physically
 *     present ID3v1 genre byte (250) survives an untouched save.
 *  4. Scalar track edits resolve TXXX:TRACKNUMBER and normalize negative values
 *     to a clear.
 *  5. "----" is reserved and rejected by the MP4 item grammar.
 *  6. ID3v2 property destinations resolve through TagLib's factory
 *     (YEAR -> TXXX, DATE -> TDRC).
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FileOperationError, MetadataError } from "../src/errors.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import type { SaveOptions } from "../src/types/save-options.ts";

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

/** Decode a rendered UTF-8/Latin-1 text frame's single field. */
function frameText(file: AudioFile, id: string): string | undefined {
  const frames = file.getId3v2Frames(id);
  if (frames.length === 0) return undefined;
  const body = frames[0].data;
  const encoding = body[0];
  const text = body.subarray(1);
  if (encoding === 1 || encoding === 2) {
    // UTF-16 (with BOM) or UTF-16BE: the field ends at a 2-byte NUL.
    let end = text.length;
    for (let i = 0; i + 1 < text.length; i += 2) {
      if (text[i] === 0 && text[i + 1] === 0) {
        end = i;
        break;
      }
    }
    const field = text.subarray(0, end);
    const bigEndian =
      encoding === 2 || (field[0] === 0xfe && field[1] === 0xff);
    const hasBom =
      encoding === 1 &&
      ((field[0] === 0xfe && field[1] === 0xff) ||
        (field[0] === 0xff && field[1] === 0xfe));
    return new TextDecoder(bigEndian ? "utf-16be" : "utf-16le").decode(
      hasBom ? field.subarray(2) : field,
    );
  }
  if (encoding !== 0 && encoding !== 3) {
    throw new Error(`unexpected text encoding: ${encoding}`);
  }
  const nul = text.indexOf(0);
  const raw = nul === -1 ? text : text.subarray(0, nul);
  return encoding === 0 ? decLatin1.decode(raw) : decUtf8.decode(raw);
}

/** Decode every null-delimited field of a text frame body. */
function frameFields(data: Uint8Array): string[] {
  const encoding = data[0];
  if (encoding !== 0 && encoding !== 3) {
    throw new Error(`unexpected text encoding: ${encoding}`);
  }
  const body = data.subarray(1);
  const fields: string[] = [];
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === 0) {
      fields.push(
        encoding === 0
          ? decLatin1.decode(body.subarray(start, i))
          : decUtf8.decode(body.subarray(start, i)),
      );
      start = i + 1;
    }
  }
  const tail = body.subarray(start);
  if (tail.length > 0) {
    fields.push(encoding === 0 ? decLatin1.decode(tail) : decUtf8.decode(tail));
  }
  return fields;
}

// --- 1. encrypted / unreadable ID3v2 frames ---------------------------------

describe("encrypted ID3v2 frames", () => {
  for (const backend of BACKENDS) {
    const encryptedBody = new Uint8Array([0x01, 0xaa, 0xbb]);
    const encrypted = frame("TIT2", encryptedBody, [0x00, 0x04]);

    it(`[${backend}] an unrelated COMPOSER edit cannot preserve an encrypted TIT2 and refuses the save`, async () => {
      const seed = await mp3With({ id3v2: [encrypted] });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      try {
        file.setProperties({ COMPOSER: ["Comp"] });
        expect(
          file.getId3v2Frames("TIT2").length,
          `${backend}: live encrypted TIT2 survives the write`,
        ).toStrictEqual(1);
        expect(
          [...file.getId3v2Frames("TIT2")[0].data],
          `${backend}: live payload bytes must be preserved`,
        ).toStrictEqual([...encryptedBody]);
        // TagLib's render blanks frame header flags, so keeping the ciphertext
        // would turn it into an ordinary text frame on reopen. The save must be
        // refused before writing instead of claiming preservation.
        expectThrows(
          () => file.save(),
          FileOperationError,
          "cannot be preserved",
        );
        expect(file.isValid(), `${backend}: handle stays valid`).toStrictEqual(
          true,
        );
        expect(
          containsBytes(file.getFileBuffer(), encryptedBody),
          `${backend}: refused save wrote nothing`,
        ).toStrictEqual(true);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] explicit setTitle replaces the encrypted TIT2`, async () => {
      const seed = await mp3With({ id3v2: [encrypted] });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setTitle("replacement");
        expect(
          file.getId3v2Frames("TIT2").length,
          `${backend}: replacement must leave one TIT2 frame`,
        ).toStrictEqual(1);
        expect(
          frameText(file, "TIT2"),
          `${backend}: live typed frame carries the replacement`,
        ).toStrictEqual("replacement");
        expect(file.save({ id3v1: "keep" }), `${backend}: save`).toStrictEqual(
          true,
        );
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getId3v2Frames("TIT2").length,
          `${backend}: one TIT2 after reopen`,
        ).toStrictEqual(1);
        expect(
          frameText(reopened, "TIT2"),
          `${backend}: replacement persisted`,
        ).toStrictEqual("replacement");
        expect(reopened.tag().title).toStrictEqual("replacement");
      } finally {
        reopened.dispose();
      }
    });
  }
});

// --- 2. WASI rating transport / shared rating model -------------------------

describe("rating transport and shared collection", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] 17 ratings round-trip`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      const ratings = Array.from({ length: 17 }, (_, i) => ({
        rating: (i + 1) / 100,
      }));
      let saved: Uint8Array;
      try {
        file.setRatings(ratings);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getRatings().map((entry) => entry.rating),
          `${backend}: all 17 entries must survive`,
        ).toStrictEqual(ratings.map((entry) => entry.rating));
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] a long POPM email round-trips untruncated`, async () => {
      const email = `${"a".repeat(300)}@example.com`;
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      let saved: Uint8Array;
      try {
        file.setRatings([{ rating: 0.5, email, counter: 7 }]);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getRatings(),
          `${backend}: long email must be preserved`,
        ).toStrictEqual([{ rating: 128 / 255, email, counter: 7 }]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] a negative counter is rejected without mutating ratings`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      let seeded: Uint8Array;
      try {
        seed.setRatings([
          { rating: 0.4, email: "keep@example.com", counter: 9 },
        ]);
        expect(seed.save(), `${backend}: seed save`).toStrictEqual(true);
        seeded = seed.getFileBuffer();
      } finally {
        seed.dispose();
      }

      const file = await tl.open(seeded);
      let saved: Uint8Array;
      try {
        let threw = false;
        try {
          file.setRatings([{ rating: 0.8, counter: -1 }]);
        } catch {
          threw = true;
        }
        expect(threw, `${backend}: negative counter must throw`).toStrictEqual(
          true,
        );
        expect(
          file.getRatings(),
          `${backend}: rejected write must not change ratings`,
        ).toStrictEqual([
          { rating: 0.4, email: "keep@example.com", counter: 9 },
        ]);
        file.tag().setTitle("After rejection");
        expect(
          file.save(),
          `${backend}: unrelated save after rejection`,
        ).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getRatings(),
          `${backend}: rejected write must not appear after save`,
        ).toStrictEqual([
          { rating: 0.4, email: "keep@example.com", counter: 9 },
        ]);
        expect(reopened.tag().title).toStrictEqual("After rejection");
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] invalid RATING text is parsed identically`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      let saved: Uint8Array;
      try {
        file.setProperties({ RATING: ["0.25", "not-a-number", "0.75"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getRatings().map((entry) => entry.rating),
          `${backend}: invalid text must be skipped`,
        ).toStrictEqual([0.25, 0.75]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

// --- 3. single MPEG duplicate policy ---------------------------------------

// Only ID3v1 is the option's business: an edit reaches every other tag the
// file holds, whichever mode saves it (taglib-mfmy.30).
describe("an MPEG save writes APEv2 edits in every id3v1 mode", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a cleared comment and a new title reach APEv2`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const results: unknown[] = [];
      const MODES = ["write", "keep", "remove"] as const;
      for (const id3v1 of MODES) {
        const file = await tl.open(
          await mp3With({
            id3v2: [textFrame("TIT2", "Kiss")],
            ape: [
              apeText("COMMENT", "apec"),
              apeText("TITLE", "Kiss"),
              apeText("MOOD", "Calm"),
            ],
            id3v1: { title: "Kiss" },
          }),
        );
        let saved: Uint8Array;
        try {
          file.setProperties({ comment: [], title: ["New"] });
          expect(file.save({ id3v1 })).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const footer = id3v1AtEnd(saved);
        const reopened = await tl.open(saved);
        const { comment, title } = reopened.properties();
        results.push({
          id3v1,
          comment,
          title,
          footer: footer && id3v1Field(footer, 3, 30),
          ape: ["apec", "Calm"].map((text) =>
            containsBytes(saved, enc.encode(text)),
          ),
          staleTitle: containsBytes(saved, apeText("TITLE", "Kiss")),
        });
        reopened.dispose();
      }
      const expected = { comment: undefined, title: ["New"] };
      const ape = { ape: [false, true], staleTitle: false };
      expect(results).toStrictEqual([
        // BASELINE: "write" always saved every tag.
        { id3v1: "write", ...expected, footer: "New", ...ape },
        { id3v1: "keep", ...expected, footer: "Kiss", ...ape },
        { id3v1: "remove", ...expected, footer: undefined, ...ape },
      ]);
    });
  }
});

// TagLib reads no item from an APEv2 tag whose footer overstates its size, or
// drops the items it cannot represent, and its save then strips or rewrites
// the whole claimed region: audio bytes included (taglib-mfmy.30).
describe("an MPEG save leaves an APEv2 tag the edit did not change byte for byte", () => {
  const rawItem = (key: string, value: number[]) =>
    cat(
      new Uint8Array([value.length, 0, 0, 0, 0, 0, 0, 0]),
      enc.encode(key),
      new Uint8Array([0, ...value]),
    );
  const claiming = (tag: Uint8Array, extra: number) => {
    const out = tag.slice();
    const view = new DataView(out.buffer);
    const at = out.length - 32 + 12;
    view.setUint32(at, view.getUint32(at, true) + extra, true);
    return out;
  };
  const MOOD = apeText("MOOD", "Calm");
  const TAGS: Record<string, Uint8Array> = {
    "a size 32 bytes too large": claiming(apev2Tag([MOOD]), 32),
    "a size 5,000 bytes too large": claiming(apev2Tag([MOOD]), 5000),
    "a Latin-1 value": apev2Tag([
      MOOD,
      rawItem("ARTIST", [66, 101, 121, 0xe9]),
    ]),
    "two items of one key": apev2Tag([MOOD, apeText("MOOD", "Loud")]),
    "a one-character key": apev2Tag([MOOD, apeText("X", "kept")]),
  };
  const EDITS: Record<string, (file: AudioFile) => void> = {
    "no edit": () => {},
    "a title edit": (file) => file.setProperty("title", "New"),
  };

  for (const backend of BACKENDS) {
    it(`[${backend}] in every id3v1 mode, with the audio before it`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const damaged: string[] = [];
      for (const [tagName, ape] of Object.entries(TAGS)) {
        const seed = await mp3With({ id3v2: [textFrame("TIT2", "Kiss")] });
        const audio = seed.subarray(
          id3v2Tag([textFrame("TIT2", "Kiss")]).length,
        );
        const source = cat(seed, ape, id3v1Tag({ title: "Kiss" }));
        for (const [editName, edit] of Object.entries(EDITS)) {
          for (const id3v1 of ["write", "keep", "remove"] as const) {
            const file = await tl.open(source.slice());
            try {
              edit(file);
              expect(file.save({ id3v1 })).toStrictEqual(true);
              const saved = file.getFileBuffer();
              const footer = id3v1 === "remove" ? 0 : 128;
              const kept = saved.subarray(
                saved.length - footer - ape.length - audio.length,
                saved.length - footer,
              );
              if (Buffer.compare(kept, cat(audio, ape)) !== 0) {
                damaged.push(`${tagName}, ${editName}, ${id3v1}`);
              }
            } finally {
              file.dispose();
            }
          }
        }
      }
      expect(damaged).toStrictEqual([]);
    });
  }
});

describe("MPEG duplicate policy", () => {
  // Every SaveOptions branch runs the lossless pass. "remove" is a baseline:
  // ID3v1 is stripped first, so no duplicate pass runs at all.
  const SAVE_OPTIONS: SaveOptions[] = [
    { id3v1: "keep" },
    { id3v1: "remove" },
    { id3v2Version: 3 },
  ];
  for (const backend of BACKENDS) {
    for (const options of SAVE_OPTIONS) {
      it(`[${backend}] a ${JSON.stringify(options)} save keeps TRCK "A1"`, async () => {
        const seed = await mp3With({
          id3v2: [textFrame("TIT2", "Song"), textFrame("TRCK", "A1")],
          id3v1: { title: "Song" },
        });
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed);
        let saved: Uint8Array;
        try {
          expect(file.save(options), `${backend}: save`).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect(
            frameText(reopened, "TRCK"),
            `${backend}: TRCK after a ${JSON.stringify(options)} save`,
          ).toStrictEqual("A1");
        } finally {
          reopened.dispose();
        }
      });
    }

    // ID3v1's typed getters hide two stored values: genre() reads "" for a
    // byte outside the list, and year() reads "????" as 0. TagLib's fill then
    // rewrote them, whether or not ID3v2 had a value of its own to offer.
    const HIDDEN_ID3V1: Array<{
      name: string;
      id3v2: Uint8Array[];
      id3v1: { year?: string; genre?: number };
    }> = [
      { name: 'year "????", no TDRC', id3v2: [], id3v1: { year: "????" } },
      {
        name: 'year "????" beside TDRC 1986',
        id3v2: [textFrame("TDRC", "1986")],
        id3v1: { year: "????" },
      },
      {
        name: 'genre 250 beside TCON "Synthwave"',
        id3v2: [textFrame("TCON", "Synthwave")],
        id3v1: { genre: 250 },
      },
      {
        name: 'genre 250 beside TCON "Rock"',
        id3v2: [textFrame("TCON", "Rock")],
        id3v1: { genre: 250 },
      },
    ];
    for (const hidden of HIDDEN_ID3V1) {
      it(`[${backend}] an unrelated edit keeps an ID3v1 ${hidden.name}`, async () => {
        const seed = await mp3With({
          id3v2: [textFrame("TIT2", "Song"), ...hidden.id3v2],
          id3v1: { title: "Song", ...hidden.id3v1 },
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
        const block = id3v1AtEnd(saved);
        expect({
          year: id3v1Field(block, 93, 4),
          genre: block?.[127],
        }).toStrictEqual({
          year: hidden.id3v1.year ?? "",
          genre: hidden.id3v1.genre ?? 255,
        });
      });
    }

    // In ID3v1.0 a 29- or 30-byte comment holds the track byte's place, so
    // filling ID3v1's track from TRCK cut the comment to 28 bytes.
    it(`[${backend}] an unrelated edit fills no track over a 30-byte ID3v1.0 comment`, async () => {
      const comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "Song"), textFrame("TRCK", "5")],
        id3v1: { title: "Song", comment30 },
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
        `${backend}: the ID3v1.0 block is byte-identical`,
      ).toStrictEqual(seed.subarray(seed.length - 128));
    });

    // The v1.0 verdict comes from the on-disk block, never from the comment's
    // length: a new ID3v1 whose comment came from a long COMM still gets the
    // track, and comment bytes 29-30 that are only padding hold nothing.
    const commFrame = (text: string) =>
      frame(
        "COMM",
        cat(
          new Uint8Array([3]),
          enc.encode("eng"),
          new Uint8Array([0]),
          enc.encode(text),
        ),
      );
    const TRACK_FILLS: Array<{
      name: string;
      seed: Parameters<typeof mp3With>[0];
    }> = [
      {
        name: "a new ID3v1 whose comment came from a 30-character COMM",
        seed: {
          id3v2: [
            textFrame("TIT2", "Song"),
            textFrame("TRCK", "5"),
            commFrame("Amazon.com Song ID: 2345678901"),
          ],
        },
      },
      {
        name: "a v1.0 comment whose NUL ends it before byte 29",
        seed: {
          id3v2: [textFrame("TIT2", "Song"), textFrame("TRCK", "5")],
          id3v1: {
            title: "Song",
            comment30: "Hi\0DEFGHIJKLMNOPQRSTUVWXYZ0123",
          },
        },
      },
      {
        name: "stale comment bytes 29-30 after an all-NUL comment",
        seed: {
          id3v2: [
            textFrame("TIT2", "Song"),
            textFrame("TRCK", "5"),
            commFrame("hello"),
          ],
          id3v1: { title: "Song", comment30: "\0".repeat(28) + "23" },
        },
      },
      {
        name: "a v1.0 comment padded with spaces to 30 bytes",
        seed: {
          id3v2: [textFrame("TIT2", "Song"), textFrame("TRCK", "5")],
          id3v1: { title: "Song", comment30: "Hello".padEnd(30, " ") },
        },
      },
    ];
    for (const fill of TRACK_FILLS) {
      it(`[${backend}] id3v1: "write" fills ID3v1's track beside ${fill.name}`, async () => {
        const seed = await mp3With(fill.seed);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed);
        let saved: Uint8Array;
        try {
          expect(
            file.save({ id3v1: "write" }),
            `${backend}: save`,
          ).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const block = id3v1AtEnd(saved);
        expect(
          [block?.[125], block?.[126]],
          `${backend}: ID3v1.1 track`,
        ).toStrictEqual([0, 5]);
      });
    }

    // A comment edit is the caller's: one that keeps the first 28 bytes must
    // not get the old 29th and 30th back.
    it(`[${backend}] a 28-character comment edit over a v1.0 comment is not reverted`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "Song")],
        id3v1: { title: "Song", comment30: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123" },
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setComment("ABCDEFGHIJKLMNOPQRSTUVWXYZ01");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        id3v1Field(id3v1AtEnd(saved), 97, 30),
        `${backend}: ID3v1 holds the edited comment`,
      ).toStrictEqual("ABCDEFGHIJKLMNOPQRSTUVWXYZ01");
    });

    // TagLib's fill overwrote a TRCK it could not read with ID3v1's track.
    it(`[${backend}] an unrelated edit keeps TRCK "A1" beside ID3v1 track 3`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "Song"), textFrame("TRCK", "A1")],
        id3v1: { title: "Song", track: 3 },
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
      const reopened = await tl.open(saved);
      try {
        expect({
          trck: frameText(reopened, "TRCK"),
          id3v1Track: id3v1AtEnd(saved)?.[126],
        }).toStrictEqual({ trck: "A1", id3v1Track: 3 });
      } finally {
        reopened.dispose();
      }
    });

    // The typed getters read only the first frame; the setter that "fills"
    // a missing value removes every frame with that ID.
    const EMPTY_FIRST: Array<[frameId: string, key: string, value: string]> = [
      ["TRCK", "TRACKNUMBER", "A1"],
      ["TIT2", "TITLE", "RealTitle"],
      ["TPE1", "ARTIST", "RealArtist"],
      ["TALB", "ALBUM", "RealAlbum"],
    ];
    for (const [frameId, key, value] of EMPTY_FIRST) {
      it(`[${backend}] an unrelated edit keeps a ${frameId} behind an empty ${frameId} frame`, async () => {
        const seed = await mp3With({
          id3v2: [
            ...(frameId === "TIT2" ? [] : [textFrame("TIT2", "Song")]),
            textFrame(frameId, ""),
            textFrame(frameId, value),
          ],
        });
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed);
        let before: string[] | undefined;
        let saved: Uint8Array;
        try {
          before = file.getProperty(key);
          file.setProperty("composer", "Edited");
          expect(file.save(), `${backend}: save`).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect({
            before,
            after: reopened.getProperty(key),
          }).toStrictEqual({ before: [value], after: [value] });
        } finally {
          reopened.dispose();
        }
      });
    }

    // "remove" copies nothing, whether or not ID3v1 was on disk. TagLib's
    // strip() keeps the in-memory ID3v1 when there is none on disk, so its
    // values used to fill a just-removed ID3v2 frame back in. The on-disk
    // instance is a baseline: TagLib frees the tag there, so it never failed.
    for (const onDisk of [false, true]) {
      it(`[${backend}] an { id3v1: "remove" } save keeps a removed TRCK removed (ID3v1 on disk: ${onDisk})`, async () => {
        const seed = await mp3With({
          id3v2: [textFrame("TIT2", "Song")],
          ...(onDisk ? { id3v1: { title: "Song" } } : {}),
        });
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed);
        let saved: Uint8Array;
        try {
          file.tag().setTrack(7);
          file.removeId3v2Frames("TRCK");
          expect(
            file.save({ id3v1: "remove" }),
            `${backend}: save`,
          ).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect({
            trck: reopened.getId3v2Frames("TRCK").length,
            id3v1: id3v1AtEnd(saved) !== undefined,
          }).toStrictEqual({ trck: 0, id3v1: false });
        } finally {
          reopened.dispose();
        }
      });
    }

    // TagUnion::properties() returns the first non-empty tag's whole map. The
    // no-op save copies ID3v1's album into a new ID3v2 tag, so properties()
    // switches from APEv2's map to ID3v2's; the 2b projection must keep it.
    it(`[${backend}] an unrelated edit leaves properties() unchanged over APEv2 + ID3v1`, async () => {
      const seed = await mp3With({
        ape: [apeText("TITLE", "ApeTitle"), apeText("ARTIST", "ApeArtist")],
        id3v1: { album: "V1Album" },
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let before: ReturnType<AudioFile["properties"]>;
      let saved: Uint8Array;
      try {
        before = file.properties();
        file.setProperty("composer", "Edited");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(reopened.properties(), `${backend}: properties()`).toStrictEqual(
          { ...before, composer: ["Edited"] },
        );
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] an unrelated edit copies no ID3v1 value over a field APEv2 carries`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "Song")],
        ape: [apeText("ARTIST", "ApeArtist")],
        id3v1: { title: "Song", artist: "V1Artist" },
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
      const reopened = await tl.open(saved);
      try {
        expect({
          tpe1: reopened.getId3v2Frames("TPE1").length,
          artist: reopened.tag().artist,
        }).toStrictEqual({ tpe1: 0, artist: "ApeArtist" });
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] APEv2 artist outranks ID3v1 after an unrelated save`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "V2Title")],
        ape: [apeText("TITLE", "ApeTitle"), apeText("ARTIST", "ApeArtist")],
        id3v1: {
          title: "V1Title",
          artist: "V1Artist",
          album: "V1Album",
          genre: 17,
        },
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ COMPOSER: ["Comp"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getProperty("ARTIST"),
          `${backend}: APEv2 artist must remain the effective value`,
        ).toStrictEqual(["ApeArtist"]);
        expect(
          reopened.getId3v2Frames("TPE1").length,
          `${backend}: ID3v1 must not be copied into ID3v2 and shadow APEv2`,
        ).toStrictEqual(0);
      } finally {
        reopened.dispose();
      }
      const block = id3v1AtEnd(saved);
      expect(block, `${backend}: ID3v1 block present`).toBeDefined();
      expect(
        id3v1Field(block, 33, 30),
        `${backend}: ID3v1 artist untouched`,
      ).toStrictEqual("V1Artist");
      expect(
        saved.some((_, i) =>
          saved
            .subarray(i, i + apeText("ARTIST", "ApeArtist").length)
            .every((b, j) => b === apeText("ARTIST", "ApeArtist")[j]),
        ),
        `${backend}: APEv2 ARTIST bytes untouched`,
      ).toStrictEqual(true);
    });

    it(`[${backend}] a physically present ID3v1 genre byte 250 survives an untouched save`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "Song")],
        id3v1: { title: "Song", genre: 250 },
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        saved[saved.length - 1],
        `${backend}: ID3v1 genre byte 250 must not become 255`,
      ).toStrictEqual(250);
    });
  }
});

// --- 4. scalar track: TXXX resolution and negative clear --------------------

describe("scalar track writes", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] setTrack(8) supersedes TXXX:TRACKNUMBER`, async () => {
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
        file.tag().setTrack(8);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          frameText(reopened, "TRCK"),
          `${backend}: TRCK updated`,
        ).toStrictEqual("8");
        expect(
          reopened.getId3v2Frames("TXXX").length,
          `${backend}: superseded TXXX:TRACKNUMBER removed`,
        ).toStrictEqual(0);
        expect(reopened.getProperty("TRACKNUMBER")).toStrictEqual(["8"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] setTrack(0) clears TXXX:TRACKNUMBER too`, async () => {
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
        file.tag().setTrack(0);
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getId3v2Frames("TRCK").length,
          `${backend}: no TRCK`,
        ).toStrictEqual(0);
        expect(
          reopened.getId3v2Frames("TXXX").length,
          `${backend}: no TXXX:TRACKNUMBER`,
        ).toStrictEqual(0);
        expect(reopened.getProperty("TRACKNUMBER")).toStrictEqual(undefined);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] a negative track value clears, with or without a total`, async () => {
      for (const total of [undefined, 12] as const) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const seed = await tl.open(
          new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
        );
        let seeded: Uint8Array;
        try {
          seed.setProperties({ TRACKNUMBER: ["3/12"] });
          expect(seed.save(), `${backend}: seed save`).toStrictEqual(true);
          seeded = seed.getFileBuffer();
        } finally {
          seed.dispose();
        }
        const file = await tl.open(seeded);
        let saved: Uint8Array;
        try {
          if (total === undefined) file.tag().setTrack(-1);
          else file.tag().setTrack(-1, total);
          expect(file.save(), `${backend}: save`).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect(
            reopened.getProperty("TRACKNUMBER"),
            `${backend}: negative value (total ${String(total)}) must clear`,
          ).toStrictEqual(undefined);
          expect(reopened.getId3v2Frames("TRCK").length).toStrictEqual(0);
        } finally {
          reopened.dispose();
        }
      }
    });
  }
});

// --- 5. MP4 "----" grammar --------------------------------------------------

describe("MP4 item key grammar reserves ----", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects the bare ---- key`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        const error = expectThrows(
          () => file.setMP4Item("----", "value"),
          MetadataError,
        );
        expect(error.message).toContain("----:mean:name");
        expectThrows(() => file.removeMP4Item("----"), MetadataError);
      } finally {
        file.dispose();
      }
    });
  }
});

// --- 6. property destination resolution through the factory -----------------

describe("ID3v2 property destination resolution", () => {
  for (const backend of BACKENDS) {
    // Slice 0c retired raw-frame ownership: a YEAR write lands, and the
    // unrelated raw TXXX:FOO it does not name survives byte-identical.
    it(`[${backend}] a YEAR property write keeps an unrelated raw TXXX`, async () => {
      const seed = await mp3With({ id3v2: [textFrame("TIT2", "Song")] });
      const rawBody = fieldsFrame("TXXX", ["FOO", "bar"]).subarray(10);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setId3v2Frames("TXXX", [rawBody]);
        file.setProperty("YEAR", "1986");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened
            .getId3v2Frames("TXXX")
            .some((f) => [...f.data].join() === [...rawBody].join()),
          `${backend}: the raw TXXX:FOO survived`,
        ).toStrictEqual(true);
        expect(reopened.getProperty("YEAR")).toStrictEqual(["1986"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] pending raw TDRC does not block setProperty("YEAR")`, async () => {
      const seed = await mp3With({ id3v2: [textFrame("TIT2", "Song")] });
      const rawBody = textFrame("TDRC", "1999").subarray(10);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setId3v2Frames("TDRC", [rawBody]);
        file.setProperty("YEAR", "1986");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getId3v2Frames("TDRC").length,
          `${backend}: raw TDRC preserved`,
        ).toStrictEqual(1);
        expect([...reopened.getId3v2Frames("TDRC")[0].data]).toStrictEqual([
          ...rawBody,
        ]);
        const txxx = reopened
          .getId3v2Frames("TXXX")
          .map((entry) => frameFields(entry.data));
        expect(
          txxx.some((fields) => fields[0] === "YEAR" && fields[1] === "1986"),
          `${backend}: YEAR lands in TXXX via the factory destination`,
        ).toStrictEqual(true);
      } finally {
        reopened.dispose();
      }
    });
  }
});
