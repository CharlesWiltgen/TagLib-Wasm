/**
 * @fileoverview The APEv2 tag at the end of MP3, APE, Musepack and WavPack
 * files, when its footer lies about its size or it holds items TagLib cannot
 * represent (taglib-mfmy.32). TagLib rewrites the tag on a save from the items
 * it could read, over the size the footer claims, so a wrong size deleted
 * audio and an unread item vanished. Every expectation here is read from the
 * saved bytes.
 */

import { describe, expect, it } from "vite-plus/test";
import { cpuTime } from "./_assert-helpers.ts";
import { readFile } from "node:fs/promises";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const FORMATS = {
  MP3: FIXTURE_PATH.mp3,
  APE: "lib/taglib/tests/data/mac-399.ape",
  MPC: "lib/taglib/tests/data/click.mpc",
  WavPack: "lib/taglib/tests/data/click.wv",
} as const;
const FORMAT_NAMES = Object.keys(FORMATS) as Array<keyof typeof FORMATS>;

const enc = new TextEncoder();
const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function item(key: string, value: string | Uint8Array, flags = 0): Uint8Array {
  const bytes = typeof value === "string" ? enc.encode(value) : value;
  return cat(
    u32(bytes.length),
    u32(flags),
    enc.encode(key),
    Uint8Array.of(0),
    bytes,
  );
}

interface TagShape {
  /** Added to the true size the footer states. */
  readonly sizeOff?: number;
  readonly count?: number;
  /** Whether a header is written, and whether the footer says so. */
  readonly header?: boolean;
  readonly headerFlag?: boolean;
}

function apeTag(items: Uint8Array[], shape: TagShape = {}): Uint8Array {
  const body = cat(...items);
  const header = shape.header ?? false;
  const flag = (shape.headerFlag ?? header) ? 0x80000000 : 0;
  const block = (extra: number) =>
    cat(
      enc.encode("APETAGEX"),
      u32(2000),
      u32(body.length + 32 + (shape.sizeOff ?? 0)),
      u32(shape.count ?? items.length),
      u32(flag + extra),
      new Uint8Array(8),
    );
  return cat(header ? block(0x20000000) : new Uint8Array(0), body, block(0));
}

const TITLE = item("Title", "Held");
const MOOD = item("Mood", "Calm", 1);
const LATIN1 = item("Artist", Uint8Array.of(66, 101, 121, 0xe9));
const PLAIN = [TITLE, MOOD];
const COVER = {
  mimeType: "image/png",
  data: Uint8Array.of(0x89, 0x50, 0x4e, 0x47),
  type: "FrontCover",
} as const;

/** Damage with one provable start: recovered, read and saved. */
const RECOVERABLE: Record<string, Uint8Array> = {
  "size 32 too large": apeTag(PLAIN, { sizeOff: 32 }),
  "size 1,000 too large": apeTag(PLAIN, { sizeOff: 1000 }),
  "size past the start of the file": apeTag(PLAIN, { sizeOff: 0x7f000000 }),
  "size 20 too small": apeTag(PLAIN, { sizeOff: -20 }),
  "size counts the header": apeTag(PLAIN, { sizeOff: 32, header: true }),
  "header flagged but absent": apeTag(PLAIN, { headerFlag: true }),
  "item count too high": apeTag(PLAIN, { count: 9 }),
  // 32-bit sizes TagLib reads as negative.
  "size over 2 GiB": apeTag(PLAIN, { sizeOff: 0x80000000 + 100_000 }),
  "size of 2^32 - 1": apeTag(PLAIN, { sizeOff: 0xffffffff - 64 }),
  "size starts at the second item": apeTag(PLAIN, {
    sizeOff: -TITLE.length,
    header: true,
  }),
  "size claims no items": apeTag(PLAIN, {
    sizeOff: -(TITLE.length + MOOD.length),
  }),
};

/** The last value holds a whole item, so two starts read one item each. */
const TWO_STARTS = apeTag([item("Title", cat(enc.encode("x"), MOOD))], {
  sizeOff: 500,
});
/** Damage with no provable start: never rewritten. */
const UNRECOVERABLE: Record<string, Uint8Array> = {
  "two possible starts": TWO_STARTS,
  "size and count both wrong": apeTag(PLAIN, { sizeOff: 45, count: 7 }),
  // The search takes no one-character key for an item, so the count never fits.
  "size claims no items, last key invalid": apeTag(
    [TITLE, MOOD, item("X", "kept")],
    { sizeOff: -(TITLE.length + MOOD.length + 8 + 2 + 4) },
  ),
  "size claims no items, one key invalid": apeTag(
    [TITLE, item("X", "kept"), MOOD],
    { sizeOff: -(TITLE.length + 8 + 2 + 4 + MOOD.length) },
  ),
};

async function audioOf(format: keyof typeof FORMATS): Promise<Uint8Array> {
  return new Uint8Array(await readFile(FORMATS[format]));
}

async function saved(
  tl: TagLib,
  source: Uint8Array,
  edit: (file: AudioFile) => void = () => {},
): Promise<Uint8Array> {
  const file = await tl.open(source.slice());
  try {
    edit(file);
    expect(file.save()).toStrictEqual(true);
    return file.getFileBuffer();
  } finally {
    file.dispose();
  }
}

function id3v1(title: string): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(enc.encode("TAG"), 0);
  tag.set(enc.encode(title), 3);
  tag[127] = 255;
  return tag;
}

const id3v1Title = (bytes: Uint8Array) =>
  Buffer.from(bytes.subarray(bytes.length - 128))
    .toString("latin1", 0, 33)
    .replace(/\0+$/, "");

/** The file without the ID3v1 footer a save may add or update. */
function withoutId3v1(bytes: Uint8Array): Uint8Array {
  const at = bytes.length - 128;
  return Buffer.from(bytes.subarray(at, at + 3)).toString() === "TAG"
    ? bytes.subarray(0, at)
    : bytes;
}

/** The audio an MP3 save keeps starts after its ID3v2 tag. */
function afterId3v2(bytes: Uint8Array): Uint8Array {
  if (Buffer.from(bytes.subarray(0, 3)).toString() !== "ID3") return bytes;
  const size = (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
  return bytes.subarray(10 + size);
}

const endsWith = (bytes: Uint8Array, tail: Uint8Array) =>
  bytes.length >= tail.length &&
  same(bytes.subarray(bytes.length - tail.length), tail);

describe("an APEv2 tag the edit does not change is kept byte for byte", () => {
  const TAGS: Record<string, Uint8Array> = {
    ...RECOVERABLE,
    ...UNRECOVERABLE,
    "well formed": apeTag(PLAIN, { header: true }),
    "a Latin-1 value": apeTag([TITLE, LATIN1]),
    "two items of one key": apeTag([MOOD, item("MOOD", "Loud")]),
    "a one-character key": apeTag([TITLE, item("X", "kept")]),
  };

  for (const backend of BACKENDS) {
    for (const format of FORMAT_NAMES) {
      it(`[${backend}] ${format}`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = await audioOf(format);
        const damaged: string[] = [];
        for (const [name, tag] of Object.entries(TAGS)) {
          const once = await saved(tl, cat(audio, tag));
          const twice = await saved(tl, once);
          const kept = cat(afterId3v2(audio), tag);
          for (const bytes of [once, twice]) {
            if (!same(afterId3v2(withoutId3v1(bytes)), kept))
              damaged.push(name);
          }
        }
        expect(damaged).toStrictEqual([]);
      });
    }
  }
});

describe("an ID3v1 footer after a damaged APEv2 tag survives", () => {
  for (const backend of BACKENDS) {
    for (const format of FORMAT_NAMES) {
      it(`[${backend}] ${format}: with and without an edit`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = await audioOf(format);
        const damaged: string[] = [];
        for (const [name, tag] of Object.entries(RECOVERABLE)) {
          const source = cat(audio, tag, id3v1("Old"));
          const untouched = await saved(tl, source);
          const edited = await saved(tl, source, (file) =>
            file.setProperty("title", "New"),
          );
          const audioIn = (bytes: Uint8Array) =>
            same(
              afterId3v2(bytes).subarray(0, afterId3v2(audio).length),
              afterId3v2(audio),
            );
          if (
            // An MP3 save fills ID3v1's empty fields, so only its title is fixed.
            !same(
              afterId3v2(withoutId3v1(untouched)),
              afterId3v2(withoutId3v1(source)),
            ) ||
            id3v1Title(untouched) !== "TAGOld" ||
            id3v1Title(edited) !== "TAGNew" ||
            !audioIn(edited)
          ) {
            damaged.push(name);
          }
        }
        expect(damaged).toStrictEqual([]);
      });
    }
  }
});

// At 131 bytes the tag's header puts the "TAG" of "APETAGEX" where an ID3v1
// block would start. Guards settle_id3v1, which asks the bytes for the block:
// without the check in trailing_id3v1_block a footer TagLib dropped looks
// present and stays lost.
describe("an APEv2 tag of 131 bytes is not taken for an ID3v1 block", () => {
  const items = [item("Title", "x".repeat(53))];
  const genreOnly = new Uint8Array(128);
  genreOnly.set(enc.encode("TAG"), 0);
  genreOnly[127] = 250;

  for (const backend of BACKENDS) {
    it(`[${backend}] an ID3v1 footer holding only an unlisted genre survives`, async () => {
      const tag = apeTag(items, { header: true });
      expect(tag.length).toBe(131);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const format of ["APE", "MPC", "WavPack"] as const) {
        const source = cat(await audioOf(format), tag, genreOnly);
        expect(same(await saved(tl, source), source), format).toBe(true);
      }
    });
  }
});

describe("a correct APEv2 footer is believed with odd items in the tag", () => {
  const pad = new Uint8Array(64);
  const odd: Record<string, (header: boolean) => Uint8Array> = {
    "zero padding after the items": (header) =>
      apeTag([TITLE, cat(MOOD, pad)], { header }),
    "an empty key": (header) =>
      apeTag([TITLE, item("", "v"), MOOD], { header }),
    "a 300-character key": (header) =>
      apeTag([TITLE, item("K".repeat(300), "v"), MOOD], { header }),
    "an old footer left after the items": (header) =>
      apeTag([TITLE, cat(MOOD, apeTag([]))], { header }),
    "an empty key first": (header) =>
      apeTag([item("", "v"), TITLE, MOOD], { header }),
    "a one-character key first, and padding": (header) =>
      apeTag([item("X", "v"), TITLE, cat(MOOD, pad)], { header }),
    "a count too low": (header) =>
      apeTag([TITLE, MOOD, item("Extra", "e")], { header, count: 2 }),
  };
  // Without a header, audio that ends in zeros can look like these.
  const needHeader = new Set([
    "an old footer left after the items",
    "an empty key first",
    "a one-character key first, and padding",
  ]);
  for (const backend of BACKENDS) {
    it(`[${backend}] the tag reads, saves and keeps what TagLib skips`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const results: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const format of FORMAT_NAMES) {
        const audio = await audioOf(format);
        for (const [name, build] of Object.entries(odd)) {
          for (const header of [true, false]) {
            const label = `${format}, ${name}, header ${header}`;
            // An MP3's MOOD reaches APEv2 only when TagLib can read it there.
            const source = cat(audio, build(header));
            if (!header && needHeader.has(name)) {
              const edit = saved(tl, source, (file) =>
                file.setPictures([COVER]),
              );
              if (format === "MP3") {
                // Its pictures go to ID3v2, and the APEv2 tag, which holds
                // none, gains none (taglib-mfmy.49.1): it stays as it is.
                expect(
                  endsWith(withoutId3v1(await edit), build(header)),
                  label,
                ).toBe(true);
              } else {
                await expect(edit, label).rejects.toThrow("APEv2");
              }
              continue;
            }
            const bytes = await saved(tl, source, (file) =>
              file.setProperty("MOOD", "New"),
            );
            const reopened = await tl.open(bytes);
            const mood = reopened.getProperty("MOOD");
            reopened.dispose();
            const text = Buffer.from(bytes).toString("latin1");
            results[label] = [
              mood,
              text.includes("Title\0Held"),
              name === "a 300-character key" ? /K{300}\0v/.test(text) : true,
              name === "a count too low" ? text.includes("Extra\0e") : true,
            ];
            expected[label] = [["New"], true, true, true];
          }
        }
      }
      expect(results).toStrictEqual(expected);
    });
  }
});

describe("a claim reaching into an older APEv2 tag is not believed", () => {
  const older = apeTag([item("Album", "old"), item("Genre", "old")]);
  for (const backend of BACKENDS) {
    for (const format of FORMAT_NAMES) {
      it(`[${backend}] ${format}: the last tag is read and edited, the older one stays`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = cat(await audioOf(format), older);
        const last = apeTag([MOOD], { sizeOff: older.length });
        const opened = await tl.open(cat(audio, last));
        const read = opened.getProperty("MOOD");
        opened.dispose();
        const bytes = await saved(tl, cat(audio, last), (file) =>
          file.setProperty("MOOD", "New"),
        );
        expect([
          read,
          same(
            afterId3v2(withoutId3v1(bytes)),
            cat(
              afterId3v2(audio),
              apeTag([item("MOOD", "New", 1)], { header: true }),
            ),
          ),
        ]).toStrictEqual([["Calm"], true]);
      });
    }
  }
});

describe("bytes before the tag that happen to read as an item stay audio", () => {
  for (const backend of BACKENDS) {
    for (const format of FORMAT_NAMES) {
      it(`[${backend}] ${format}`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const cc = item("Mood", "CC");
        // The last four audio bytes state a length that ends at the footer.
        const audio = cat(await audioOf(format), u32(cc.length - 5));
        const source = cat(audio, apeTag([cc], { sizeOff: 4 }));
        const opened = await tl.open(source.slice());
        const read = opened.getProperty("MOOD");
        opened.dispose();
        const bytes = await saved(tl, source, (file) =>
          file.setProperty("MOOD", "New"),
        );
        expect([
          read,
          same(
            afterId3v2(withoutId3v1(bytes)),
            cat(
              afterId3v2(audio),
              apeTag([item("MOOD", "New")], { header: true }),
            ),
          ),
        ]).toStrictEqual([["CC"], true]);
      });
    }
  }
});

// Audio ending in a small number and zeros reads as an item with no key, here
// one whose value swallows the first real item, so the stated count still
// fits; the invalid key leaves the search nothing to find (found by fuzzing).
describe("audio that reads as an item with no key is not pulled into the tag", () => {
  for (const backend of BACKENDS) {
    for (const format of ["APE", "MPC", "WavPack"] as const) {
      it(`[${backend}] ${format}`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const plain = await audioOf(format);
        const items = [TITLE, item("X", "kept"), MOOD];
        const moved: number[] = [];
        for (let zeros = 0; zeros <= 40; zeros++) {
          const fake = cat(
            u32(zeros + TITLE.length),
            new Uint8Array(5 + zeros),
          );
          const audio = cat(plain, fake);
          const file = await tl.open(
            cat(audio, apeTag(items, { sizeOff: fake.length })),
          );
          try {
            file.setProperty("title", "New");
            expect(() => file.save()).toThrow("APEv2");
          } catch {
            moved.push(zeros);
          }
          const bytes = file.getFileBuffer();
          file.dispose();
          if (!same(bytes.subarray(0, audio.length), audio)) moved.push(zeros);
        }
        expect(moved).toStrictEqual([]);
      });
    }
  }
});

describe("an edit of an APEv2 tag with a wrong footer keeps the audio", () => {
  for (const backend of BACKENDS) {
    for (const format of FORMAT_NAMES) {
      it(`[${backend}] ${format}: the real start is found, read and rewritten`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = await audioOf(format);
        const results: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        // The edited item in place, the other one untouched, a correct footer.
        const tag = apeTag([item("TITLE", "New"), MOOD], { header: true });
        for (const [name, broken] of Object.entries(RECOVERABLE)) {
          const source = cat(audio, broken);
          const opened = await tl.open(source.slice());
          const mood = opened.getProperty("MOOD");
          opened.dispose();
          const bytes = withoutId3v1(
            await saved(tl, source, (file) => file.setProperty("title", "New")),
          );
          results[name] = {
            mood,
            kept: same(afterId3v2(bytes), cat(afterId3v2(audio), tag)),
          };
          expected[name] = { mood: ["Calm"], kept: true };
        }
        expect(results).toStrictEqual(expected);
      });

      it(`[${backend}] ${format}: with no provable start the save is refused and nothing changes`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = await audioOf(format);
        for (const [name, broken] of Object.entries(UNRECOVERABLE)) {
          const source = cat(audio, broken);
          const file = await tl.open(source.slice());
          try {
            file.setPictures([COVER]);
            if (format === "MP3") {
              // Its pictures go to ID3v2, and the APEv2 tag, which holds none,
              // gains none (taglib-mfmy.49.1): it stays as it is.
              expect(file.save(), name).toBe(true);
              expect(
                endsWith(withoutId3v1(file.getFileBuffer()), broken),
                name,
              ).toBe(true);
            } else {
              expect(() => file.save(), name).toThrow("APEv2");
              expect(same(file.getFileBuffer(), source), name).toBe(true);
            }
          } finally {
            file.dispose();
          }
        }
      });
    }
  }
});

/** Items whose count the footer understates: all are read and kept. */
const WORK = item("Work", "Opus 1");
const ODD = item("X", "kept");
const NOTE = item("Note", "x APETAGEX y");
const UNDERCOUNTED: Record<string, [Uint8Array[], TagShape]> = {
  "a count too low": [[WORK, TITLE, MOOD], { count: 2 }],
  "a count too low, a marker in the last value": [
    [WORK, TITLE, MOOD, NOTE],
    { count: 2 },
  ],
  "a count too low, with a header": [
    [WORK, TITLE, MOOD],
    { count: 2, header: true },
  ],
};

/** Tags whose claimed or found start may not be the first item's. */
type Doubt = [Uint8Array[], TagShape];
const DOUBTFUL: Record<string, Doubt> = {
  ...Object.fromEntries<Doubt>(
    [
      ODD,
      item("", "kept"),
      item("K".repeat(300), "v"),
      item("Foo", "o", 0x100),
    ].flatMap((odd, i): [string, Doubt][] => [
      [
        `odd item ${i} in front of the claimed start`,
        [[WORK, odd, TITLE], { sizeOff: -(WORK.length + odd.length) }],
      ],
      [
        `odd item ${i} first, a count too low`,
        [[odd, WORK, TITLE], { count: 1 }],
      ],
    ]),
  ),
  "a key outside ASCII first, a count too low": [
    [cat(u32(1), u32(0), Uint8Array.of(0xe9, 0x6b, 0, 0x6f)), WORK, TITLE],
    { count: 1 },
  ],
  "size too large and count too low": [
    [WORK, TITLE, MOOD],
    { count: 2, sizeOff: 32 },
  ],
  "no items, over zeros that can be audio": [
    [new Uint8Array(40)],
    { count: 0 },
  ],
  "size and count leave out the first item": [
    [WORK, ODD, TITLE],
    { count: 0, sizeOff: -WORK.length },
  ],
};

describe("an APEv2 tag with a wrong footer keeps all its items", () => {
  for (const backend of BACKENDS) {
    for (const format of FORMAT_NAMES) {
      it(`[${backend}] ${format}: items past the stated number are read and kept`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = await audioOf(format);
        for (const [name, [items, shape]] of Object.entries(UNDERCOUNTED)) {
          const source = cat(audio, apeTag(items, shape));
          const file = await tl.open(source.slice());
          // An MP3 shows its ID3v2 title; these are in the APEv2 tag alone.
          const read = ["WORK", "MOOD"].flatMap(
            (key) => file.getProperty(key) ?? [],
          );
          file.dispose();
          const edited = withoutId3v1(
            await saved(tl, source, (f) => f.setProperty("title", "New")),
          );
          const expected = apeTag(
            items.map((held) => (held === TITLE ? item("TITLE", "New") : held)),
            { header: true },
          );
          expect([name, read, endsWith(edited, expected)]).toStrictEqual([
            name,
            ["Opus 1", "Calm"],
            true,
          ]);
        }
      });

      it(`[${backend}] ${format}: an edit is refused when the first item is in doubt`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = await audioOf(format);
        for (const [name, [items, shape]] of Object.entries(DOUBTFUL)) {
          const tag = apeTag(items, shape);
          const source = cat(audio, tag);
          const file = await tl.open(source.slice());
          try {
            file.setPictures([COVER]);
            file.setProperty("title", "New");
            if (format === "MP3") {
              // Its pictures go to ID3v2, and the APEv2 tag, which holds none,
              // gains none (taglib-mfmy.49.1). The title reaches the tag where
              // TagLib reads one there, and the save is refused; elsewhere the
              // tag stays as it is.
              let refused = false;
              try {
                file.save();
              } catch (error) {
                refused = /APEv2 tag's start/.test(String(error));
                if (!refused) throw error;
              }
              expect(
                refused || endsWith(withoutId3v1(file.getFileBuffer()), tag),
                name,
              ).toBe(true);
            } else {
              expect(() => file.save(), name).toThrow(
                /^unclear-ape-tag: The save was refused: The APEv2 tag's start/,
              );
            }
          } finally {
            file.dispose();
          }
          expect(
            endsWith(withoutId3v1(await saved(tl, source)), tag),
            name,
          ).toBe(true);
        }
      });

      it(`[${backend}] ${format}: audio that reads as a one-character key stays audio`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = cat(
          await audioOf(format),
          new Uint8Array(8),
          Uint8Array.of(0x41),
          new Uint8Array(55),
        );
        const source = cat(audio, apeTag(PLAIN, { sizeOff: 64 }));
        const edited = withoutId3v1(
          await saved(tl, source, (f) => f.setProperty("title", "New")),
        );
        expect(
          endsWith(
            edited,
            cat(
              audio.subarray(-64),
              apeTag([item("TITLE", "New"), MOOD], { header: true }),
            ),
          ),
        ).toBe(true);
      });

      it(`[${backend}] ${format}: a duplicate past the stated number stays in the background`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = await audioOf(format);
        const held = item("Work", "New");
        const stale = item("Work", "Old");
        const source = cat(audio, apeTag([held, TITLE, stale], { count: 2 }));
        const work = async (bytes: Uint8Array) => {
          const file = await tl.open(bytes.slice());
          const value = file.getProperty("WORK");
          file.dispose();
          return value;
        };
        const edited = await saved(tl, source, (f) =>
          f.setProperty("title", "New"),
        );
        const cleared = await saved(tl, source, (f) =>
          f.removeProperty("WORK"),
        );
        const at = Buffer.from(edited).lastIndexOf("APETAGEX");
        expect({
          read: await work(source),
          afterAnEdit: await work(edited),
          counted: edited[at + 16],
          kept: Buffer.from(edited).includes(Buffer.from(stale)),
          afterRemoval: await work(cleared),
        }).toStrictEqual({
          read: ["New"],
          afterAnEdit: ["New"],
          counted: 2,
          kept: true,
          afterRemoval: undefined,
        });
      });

      it(`[${backend}] ${format}: zero padding is no item`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = await audioOf(format);
        for (const count of [2, 3, 9]) {
          for (const zeros of [17, 18]) {
            const items = [WORK, TITLE, MOOD];
            const padded = cat(...items, new Uint8Array(zeros));
            const whole = apeTag([padded], { count });
            const edited = withoutId3v1(
              await saved(tl, cat(audio, whole), (f) =>
                f.setProperty("title", "New"),
              ),
            );
            expect(
              endsWith(
                edited,
                apeTag([WORK, item("TITLE", "New"), MOOD], { header: true }),
              ),
              `${count} ${zeros}`,
            ).toBe(true);
          }
        }
      });
    }

    it(`[${backend}] zeros between the items are not items`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const left = cat(new Uint8Array(18), NOTE);
      const source = cat(
        await audioOf("APE"),
        apeTag([TITLE, WORK, left], { count: 2, header: true }),
      );
      const edited = withoutId3v1(
        await saved(tl, source, (f) => f.setProperty("title", "New")),
      );
      expect(
        endsWith(
          edited,
          apeTag([item("TITLE", "New"), WORK, left], {
            count: 2,
            header: true,
          }),
        ),
      ).toBe(true);
    });

    it(`[${backend}] a wrong footer behind printable audio opens in good time`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      // LAME pads the frames of digital silence with runs of "U".
      const source = cat(
        await audioOf("APE"),
        new Uint8Array(8_000_000).fill(0x55),
        apeTag([WORK, TITLE], { sizeOff: 32 }),
      );
      const start = cpuTime();
      const file = await tl.open(source);
      const took = cpuTime() - start;
      const work = file.getProperty("WORK");
      file.dispose();
      expect(work).toStrictEqual(["Opus 1"]);
      // Seconds when each position was read as a key first.
      expect(took).toBeLessThan(700);
    });

    it(`[${backend}] an item in front of a last one over 16 MB refuses the edit`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const big = item("Cover Art (Front)", new Uint8Array(17_000_000), 2);
      const source = cat(
        await audioOf("APE"),
        apeTag([WORK, ODD, big], { sizeOff: -(WORK.length + ODD.length) }),
      );
      const file = await tl.open(source);
      try {
        file.setProperty("title", "New");
        expect(() => file.save()).toThrow(
          /^unclear-ape-tag: The save was refused: The APEv2 tag's start/,
        );
      } finally {
        file.dispose();
      }
    });
  }
});

describe("a total inside an APEv2 number is part of the tag", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] an edit of either keeps it there`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = cat(
        new Uint8Array(await readFile(FORMATS.MP3)),
        apeTag([item("Track", "7/10")]),
      );
      const about = async (edit: Record<string, string[]>) => {
        const bytes = await saved(tl, source, (file) =>
          file.setProperties(edit),
        );
        const ape = Buffer.from(bytes).toString("latin1").split("APETAGEX")[1];
        return [
          /TRACK\0([\d/]+)/i.exec(ape)?.[1],
          /TRACKTOTAL\0(\d+)/i.exec(ape)?.[1],
        ];
      };
      expect([
        await about({ trackNumber: ["8"], totalTracks: ["12"] }),
        await about({ totalTracks: ["12"] }),
        await about({ trackNumber: ["8"] }),
      ]).toStrictEqual([
        ["8/12", undefined],
        ["7/12", undefined],
        ["8/10", undefined],
      ]);
    });
  }
});

describe("an edit of an APEv2 tag keeps the items TagLib cannot represent", () => {
  for (const backend of BACKENDS) {
    for (const format of FORMAT_NAMES) {
      it(`[${backend}] ${format}`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const audio = await audioOf(format);
        const others = [
          LATIN1,
          MOOD,
          item("MOOD", "Loud"),
          item("X", "kept"),
          item("Cover Art (Back)", Uint8Array.of(98, 0, 1, 2), 2),
        ];
        const source = cat(audio, apeTag([TITLE, ...others]));
        const edited = withoutId3v1(
          await saved(tl, source, (file) => file.setProperty("title", "New")),
        );
        const cleared = withoutId3v1(
          await saved(tl, source, (file) =>
            file.setProperties({ title: [], artist: [], MOOD: [] }),
          ),
        );
        expect({
          edited: endsWith(
            edited,
            apeTag([item("TITLE", "New"), ...others], { header: true }),
          ),
          cleared: endsWith(cleared, apeTag(others.slice(3), { header: true })),
        }).toStrictEqual({ edited: true, cleared: true });
      });
    }
  }
});
