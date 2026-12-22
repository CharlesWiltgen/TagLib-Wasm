/**
 * @fileoverview An edit of one M4A tag atom leaves the bytes of all others, in
 * their order, also of what TagLib reads differently, or not at all: it makes
 * the whole list anew from what it has read (taglib-mfmy.52).
 */

import { describe, expect, it } from "vite-plus/test";
import { expectThrows } from "./_assert-helpers.ts";
import { readFile } from "node:fs/promises";
import fc from "fast-check";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH, GNRE_GENRE_FIXTURES } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const enc = new TextEncoder();
const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const latin1 = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const u32 = (n: number) =>
  Uint8Array.from([24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff));

const atom = (name: string, ...body: Uint8Array[]) => {
  const content = cat(...body);
  return cat(u32(content.length + 8), latin1(name), content);
};
const data = (type: number, value: Uint8Array, locale = 0) =>
  atom("data", u32(type), u32(locale), value);
const text = (name: string, value: string) =>
  atom(name, data(1, enc.encode(value)));
const custom = (mean: string, name: string, ...values: Uint8Array[]) =>
  atom(
    "----",
    atom("mean", u32(0), enc.encode(mean)),
    atom("name", u32(0), enc.encode(name)),
    ...values,
  );

interface Place {
  name: string;
  start: number;
  end: number;
}

function children(bytes: Uint8Array, start: number, end: number): Place[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found: Place[] = [];
  for (let at = start; at + 8 <= end;) {
    const name = Buffer.from(bytes.subarray(at + 4, at + 8)).toString("latin1");
    const stated = view.getUint32(at);
    const size = stated === 1 ? view.getUint32(at + 12) : stated;
    if (size < 8) break;
    found.push({ name, start: at, end: at + size });
    at += size;
  }
  return found;
}

/** moov, udta, meta and ilst, each inside the one before. */
function pathToList(bytes: Uint8Array): Place[] {
  const path: Place[] = [];
  let [start, end] = [0, bytes.length];
  for (const name of ["moov", "udta", "meta", "ilst"]) {
    const next = children(bytes, start, end).find((a) => a.name === name)!;
    path.push(next);
    start = next.start + (name === "meta" ? 12 : 8);
    end = next.end;
  }
  return path;
}

const atomsIn = (bytes: Uint8Array) => {
  const list = pathToList(bytes).at(-1)!;
  return children(bytes, list.start + 8, list.end).map((a) =>
    bytes.slice(a.start, a.end),
  );
};

/** \a file, whose audio comes first, with these tag atoms instead of its own. */
function withAtoms(file: Uint8Array, atoms: readonly Uint8Array[]) {
  const path = pathToList(file);
  const list = path.at(-1)!;
  const content = cat(...atoms);
  const out = cat(
    file.subarray(0, list.start + 8),
    content,
    file.subarray(list.end),
  );
  for (const { start, end } of path) {
    out.set(
      u32(end - start + content.length - (list.end - list.start - 8)),
      start,
    );
  }
  return out;
}

/** \a file with \a bytes behind all else in the atom \a name, which ends the file. */
function insertAtEnd(file: Uint8Array, name: string, bytes: Uint8Array) {
  const path = pathToList(file);
  const parents = path.slice(0, path.findIndex((a) => a.name === name) + 1);
  const { end } = parents.at(-1)!;
  const out = cat(file.subarray(0, end), bytes, file.subarray(end));
  for (const { start, end: last } of parents) {
    out.set(u32(last - start + bytes.length), start);
  }
  return out;
}

const JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3);

const ATOMS: readonly Uint8Array[] = [
  text("\xa9nam", "Title"),
  text("\xa9nam", "Another title"),
  // Text of a type TagLib does not take for text.
  atom("\xa9alb", data(0, enc.encode("Album"))),
  atom("gnre", data(0, Uint8Array.of(0, 200))),
  atom("trkn", data(0, Uint8Array.of(0, 0, 0, 3, 0, 12, 0, 9))),
  // Four bytes, where TagLib writes two.
  atom("tmpo", data(21, Uint8Array.of(0, 0, 0, 120))),
  atom("\xa9ART", data(1, enc.encode("Artist"), 0x55c4)),
  atom("xyzw", data(21, Uint8Array.of(7))),
  atom("junk", enc.encode("no data atom")),
  atom("none"),
  atom("covr", data(13, JPEG), atom("name", enc.encode("cover.jpg"))),
  custom("org.x", "mixed", data(1, enc.encode("a")), data(21, JPEG)),
  custom("org.x", "twice", data(1, enc.encode("1"))),
  custom("org.x", "twice", data(1, enc.encode("2"))),
  // A 64-bit size.
  cat(u32(1), latin1("long"), u32(0), u32(40), data(1, enc.encode("LONGTEXT"))),
];

describe("an edit leaves the bytes of every other M4A atom", () => {
  for (const backend of BACKENDS) {
    const saved = async (
      source: Uint8Array,
      edit: (file: AudioFile) => unknown = (file) =>
        file.setProperty("composer", "New"),
    ) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      try {
        edit(file);
        expect(file.save()).toStrictEqual(true);
        return file.getFileBuffer();
      } finally {
        file.dispose();
      }
    };
    const base = async () =>
      new Uint8Array(await readFile(GNRE_GENRE_FIXTURES.omit));
    const isComposer = (a: Uint8Array) => hex(a.subarray(4, 8)) === "a9777274";
    const composer = (value: string) => text("\xa9wrt", value);

    it(`[${backend}] whatever TagLib makes of them`, async () => {
      const source = withAtoms(await base(), [composer("Old"), ...ATOMS]);
      expect(atomsIn(source).length).toStrictEqual(ATOMS.length + 1);
      const out = atomsIn(
        await saved(await saved(source), (file) =>
          file.setProperty("composer", "Newer"),
        ),
      );
      expect(out.filter((a) => !isComposer(a)).map(hex)).toStrictEqual(
        ATOMS.map(hex),
      );
      expect(out.filter(isComposer).map(hex)).toStrictEqual([
        hex(composer("Newer")),
      ]);
    });

    it(`[${backend}] and replaces every atom of the edited one`, async () => {
      const source = withAtoms(await base(), ATOMS);
      const out = atomsIn(
        await saved(source, (file) =>
          file.setProperties({
            title: ["New"],
            album: ["New"],
            genre: ["New"],
          }),
        ),
      );
      const kept = ATOMS.slice(4).map(hex);
      const all = out.map(hex);
      expect(all.filter((a) => kept.includes(a))).toStrictEqual(kept);
      expect(all.filter((a) => !kept.includes(a)).sort()).toStrictEqual(
        ["\xa9nam", "\xa9alb", "\xa9gen"]
          .map((name) => hex(text(name, "New")))
          .sort(),
      );
    });

    it(`[${backend}] with a last one that has no size, or zeros behind it`, async () => {
      const [title, artist] = [
        text("\xa9nam", "Title"),
        text("\xa9ART", "Artist"),
      ];
      const open = artist.slice();
      open.set(u32(0));
      const file = await base();
      const longer = cat(file, atom("free", new Uint8Array(32)));
      const sources: Record<string, Uint8Array> = {
        "no size, at the end of the file": withAtoms(file, [title, open]),
        "no size": withAtoms(longer, [title, open]),
      };
      for (const n of [1, 4, 8, 12]) {
        const zeros = new Uint8Array(n);
        sources[`${n} zeros`] = withAtoms(longer, [title, artist, zeros]);
      }
      for (const [name, source] of Object.entries(sources)) {
        const once = await saved(source);
        const twice = await saved(once, (f) => f.setProperty("title", "New"));
        expect(atomsIn(twice).map(hex), name).toStrictEqual(
          [artist, composer("New"), text("\xa9nam", "New")].map(hex),
        );
        expect(twice.length - source.length, name).toBeLessThan(2048);
      }
    });

    it(`[${backend}] in a list that states too small a size`, async () => {
      const list = [
        text("\xa9nam", "Title"),
        text("\xa9ART", "The whole artist name"),
      ];
      const padded = insertAtEnd(
        await base(),
        "meta",
        atom("free", new Uint8Array(200)),
      );
      const source = withAtoms(padded, list);
      const { start, end } = pathToList(source).at(-1)!;
      source.set(u32(end - start - 12), start);
      const out = await saved(source, (f) => f.setProperty("title", "New"));
      expect(atomsIn(out).map(hex)).toStrictEqual(
        [list[1], text("\xa9nam", "New")].map(hex),
      );
    });

    it(`[${backend}] and a file TagLib damages does no harm to the next`, async () => {
      // TagLib puts a new udta inside the 64-bit size of a moov.
      const good = await base();
      const [moov, udta] = pathToList(good);
      const rest = cat(
        good.subarray(moov.start + 8, udta.start),
        good.subarray(udta.end),
      );
      const broken = cat(
        good.subarray(0, moov.start),
        u32(1),
        latin1("moov"),
        u32(0),
        u32(rest.length + 16),
        rest,
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (let i = 0; i < 150; i++) {
        const file = await tl.open(broken.slice());
        file.setProperty("title", "New");
        expectThrows(() => file.save(), "SAVE_FAILED");
        file.dispose();
      }
      expect(atomsIn(await saved(good)).length).toBeGreaterThan(0);
    });

    it(`[${backend}] beside stems, which follow the list`, async () => {
      const file = await base();
      const stem = atom("stem", enc.encode('{"stems":[]}'));
      const source = insertAtEnd(file, "udta", stem);
      const value = "long".repeat(2000);
      const out = await saved(source, (f) => f.setProperty("composer", value));
      const place = pathToList(out)[1];
      const stems = children(out, place.start + 8, place.end).filter(
        (a) => a.name === "stem",
      );
      expect(stems.map((a) => hex(out.subarray(a.start, a.end)))).toStrictEqual(
        [hex(stem)],
      );
      expect(atomsIn(out).map(hex)).toStrictEqual(
        [...atomsIn(source), composer(value)].map(hex),
      );
    });

    it(`[${backend}] in good time, however many there are`, async () => {
      const cover = atom("covr", data(13, new Uint8Array(1_000_000).fill(7)));
      const source = withAtoms(await base(), [
        cover,
        ...Array.from({ length: 9000 }, () => atom("covr")),
      ]);
      const start = performance.now();
      await saved(source);
      // 1.9 to 6.8 s when the cover was compared for each of them.
      expect(performance.now() - start).toBeLessThan(1000);
    });

    it(`[${backend}] in real files, with the audio where they say it is`, async () => {
      for (const path of [
        FIXTURE_PATH.m4a,
        "tests/test-files/mp4/chapters-both.m4a",
        "tests/test-files/mp4/alac.m4a",
      ]) {
        const source = new Uint8Array(await readFile(path));
        // Too long for the padding, so that the audio moves.
        const value = "New".repeat(5000);
        const out = await saved(source, (f) =>
          f.setProperty("composer", value),
        );
        expect(
          atomsIn(out)
            .filter((a) => !isComposer(a))
            .map(hex),
          path,
        ).toStrictEqual(
          atomsIn(source)
            .filter((a) => !isComposer(a))
            .map(hex),
        );
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(out);
        expect(file.getProperty("composer")).toStrictEqual([value]);
        file.dispose();
        expect(firstChunk(out), path).toStrictEqual(firstChunk(source));
      }
    });

    it(`[${backend}] for any atoms`, async () => {
      const value = fc.uint8Array({ maxLength: 60 });
      const type = fc.constantFrom(0, 1, 2, 13, 14, 21, 99);
      const box = fc.tuple(type, value).map(([t, v]) => data(t, v));
      const boxes = fc.array(box, { maxLength: 3 });
      const names =
        "\xa9nam \xa9ART \xa9gen \xa9day aART trkn disk cpil tmpo gnre covr stik rtng plID rate purl desc xyzw";
      const anyAtom = fc.oneof(
        fc
          .tuple(fc.constantFrom(...names.split(" ")), boxes)
          .map(([name, all]) => atom(name, ...all)),
        fc
          .tuple(fc.constantFrom("A", "b:c", ""), boxes)
          .map(([name, all]) => custom("org.x", name, ...all)),
        fc
          .tuple(fc.constantFrom("\xa9nam", "covr", "----"), value)
          .map(([name, junk]) => atom(name, junk)),
      );
      const file = await base();
      await fc.assert(
        fc.asyncProperty(
          fc.array(anyAtom, { maxLength: 10 }),
          async (atoms) => {
            const out = atomsIn(await saved(withAtoms(file, atoms)));
            expect(out.filter((a) => !isComposer(a)).map(hex)).toStrictEqual(
              atoms.map(hex),
            );
          },
        ),
        // Data integrity, but each run opens and saves a file.
        { numRuns: 200 },
      );
    });
  }
});

/** The bytes at the first chunk offset a file states. */
function firstChunk(bytes: Uint8Array): string {
  const at = Buffer.from(bytes).indexOf("stco");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = view.getUint32(at + 12);
  return hex(bytes.subarray(offset, offset + 64));
}
