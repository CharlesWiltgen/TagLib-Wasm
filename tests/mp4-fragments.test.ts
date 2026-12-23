/**
 * A save keeps the audio of a fragmented MP4 (taglib-mfmy.71). Each fragment can
 * state where its samples start, from the beginning of the file. TagLib corrects that
 * in the first one alone when a tag moves them all.
 *
 * The samples are read here as a player reads them: from where the file says that they
 * are. Length and sample rate say nothing about that.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";

type Atom = { name: string; start: number; body: number; end: number };

function atomsIn(file: Buffer, from: number, to: number): Atom[] {
  const atoms: Atom[] = [];
  for (let at = from; at + 8 <= to;) {
    const size = file.readUInt32BE(at);
    const name = file.toString("latin1", at + 4, at + 8);
    atoms.push({ name, start: at, body: at + 8, end: at + size });
    at += size;
  }
  return atoms;
}

const named = (file: Buffer, parent: Atom, name: string) =>
  atomsIn(file, parent.body, parent.end).filter((atom) => atom.name === name);

/** The bytes of all samples of one `traf`, ISO/IEC 14496-12 8.8.7 and 8.8.8. */
function samplesOf(file: Buffer, moof: Atom, traf: Atom): Buffer[] {
  const [tfhd] = named(file, traf, "tfhd");
  const has = file.readUInt32BE(tfhd.body) & 0xffffff;
  let at = tfhd.body + 8;
  let base = moof.start;
  if (has & 0x01) {
    base = Number(file.readBigUInt64BE(at));
    at += 8;
  }
  at += (has & 0x02 ? 4 : 0) + (has & 0x08 ? 4 : 0);
  const defaultSize = has & 0x10 ? file.readUInt32BE(at) : 0;

  return named(file, traf, "trun").flatMap((trun) => {
    const flags = file.readUInt32BE(trun.body) & 0xffffff;
    const count = file.readUInt32BE(trun.body + 4);
    let entry = trun.body + 8;
    let position = base;
    if (flags & 0x01) {
      position += file.readInt32BE(entry);
      entry += 4;
    }
    if (flags & 0x04) entry += 4;
    return Array.from({ length: count }, () => {
      if (flags & 0x100) entry += 4;
      const size = flags & 0x200 ? file.readUInt32BE(entry) : defaultSize;
      if (flags & 0x200) entry += 4;
      entry += (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
      position += size;
      return file.subarray(position - size, position);
    });
  });
}

const moofsOf = (file: Buffer) =>
  atomsIn(file, 0, file.length).filter((atom) => atom.name === "moof");

function audioOf(data: Uint8Array): string {
  const file = Buffer.from(data);
  const samples = moofsOf(file).flatMap((moof) =>
    named(file, moof, "traf").flatMap((traf) => samplesOf(file, moof, traf)),
  );
  return Buffer.concat(samples).toString("hex");
}

/** Where the seek index says that each fragment starts, 8.8.10. */
function indexOf(data: Uint8Array): number[] {
  const file = Buffer.from(data);
  const [mfra] = atomsIn(file, 0, file.length).filter((a) => a.name === "mfra");
  const [tfra] = named(file, mfra, "tfra");
  expect(file[tfra.body], "64-bit entries").toBe(1);
  const count = file.readUInt32BE(tfra.body + 12);
  // A time and a position of 8 bytes each, then three numbers of one byte.
  return Array.from({ length: count }, (_, i) =>
    Number(file.readBigUInt64BE(tfra.body + 16 + i * 19 + 8)),
  );
}

/**
 * The fixture with its atoms in another order, or with more of them. What it states
 * about positions follows, and names the audio itself where `direct` is set.
 */
function arranged(
  source: Uint8Array,
  arrange: (atoms: { name: string; data: Buffer }[]) => { data: Buffer }[],
  direct = false,
): Uint8Array {
  const file = Buffer.from(source);
  const before = atomsIn(file, 0, file.length);
  const parts = before.map(({ name, start, end }) => ({
    name,
    start,
    end,
    data: Buffer.from(file.subarray(start, end)),
  }));
  const placed = arrange(parts);
  const out = Buffer.concat(placed.map(({ data }) => data));
  const moved = (position: number) => {
    const part = parts.find((p) => p.start <= position && position < p.end)!;
    const index = placed.indexOf(part);
    const at = placed.slice(0, index).reduce((n, p) => n + p.data.length, 0);
    return BigInt(at + position - part.start);
  };
  for (const moof of moofsOf(out)) {
    for (const traf of named(out, moof, "traf")) {
      const [tfhd] = named(out, traf, "tfhd");
      const base = Number(out.readBigUInt64BE(tfhd.body + 8));
      const offsetAt = named(out, traf, "trun")[0].body + 8;
      const offset = direct ? out.readInt32BE(offsetAt) : 0;
      out.writeBigUInt64BE(moved(base + offset), tfhd.body + 8);
      if (direct) out.writeInt32BE(0, offsetAt);
    }
  }
  const [mfra] = atomsIn(out, 0, out.length).filter((a) => a.name === "mfra");
  const [tfra] = named(out, mfra, "tfra");
  indexOf(out).forEach((position, i) => {
    out.writeBigUInt64BE(moved(position), tfra.body + 16 + i * 19 + 8);
  });
  return new Uint8Array(out);
}

/** The fixture with a base of 0, and each `trun` counting from there. */
function fromZero(source: Uint8Array): Uint8Array {
  const out = Buffer.from(source);
  for (const moof of moofsOf(out)) {
    for (const traf of named(out, moof, "traf")) {
      const [tfhd] = named(out, traf, "tfhd");
      const base = Number(out.readBigUInt64BE(tfhd.body + 8));
      out.writeBigUInt64BE(0n, tfhd.body + 8);
      for (const trun of named(out, traf, "trun")) {
        const at = trun.body + 8;
        out.writeInt32BE(out.readInt32BE(at) + base, at);
      }
    }
  }
  return new Uint8Array(out);
}

const LAYOUTS: Record<string, (source: Uint8Array) => Uint8Array> = {
  "as ffmpeg writes it": (source) => source,
  "with all audio in front of the fragments": (source) =>
    arranged(
      source,
      (atoms) => {
        const of = (...names: string[]) =>
          atoms.filter(({ name }) => names.includes(name));
        return [
          ...of("ftyp", "moov"),
          ...of("mdat"),
          ...of("moof"),
          ...of("mfra"),
        ];
      },
      true,
    ),
  "with positions counted from the start of the file": fromZero,
  // TagLib reads 50,000 atoms, and takes what follows for garbage.
  "with more atoms than TagLib reads": (source) =>
    arranged(source, (atoms) => {
      const free = Buffer.from("\x00\x00\x00\x08free", "latin1");
      const at = atoms.findIndex(({ name }) => name === "mdat") + 1;
      const many = Array.from({ length: 49_980 }, () => ({ data: free }));
      return [...atoms.slice(0, at), ...many, ...atoms.slice(at)];
    }),
  // TagLib takes the zeros for an atom up to the end of the file.
  "with user data that ends in zeros, as QuickTime's": (source) =>
    arranged(source, (atoms) => {
      const moov = atoms.find(({ name }) => name === "moov")!;
      const [udta] = named(
        moov.data,
        { name: "moov", start: 0, body: 8, end: moov.data.length },
        "udta",
      );
      expect(udta.end).toBe(moov.data.length);
      moov.data.writeUInt32BE(udta.end - udta.start + 4, udta.start);
      moov.data = Buffer.concat([moov.data, Buffer.alloc(4)]);
      moov.data.writeUInt32BE(moov.data.length, 0);
      return atoms;
    }),
};

const PATH = join(import.meta.dirname, "test-files/mp4/fragmented.m4a");

const EDITS: Record<string, (file: AudioFile) => void> = {
  "a title": (file) => file.setProperty("title", "New title"),
  "a picture": (file) =>
    file.addPicture({
      type: "FrontCover",
      mimeType: "image/png",
      data: new Uint8Array(5000).fill(7),
    }),
  "Nero chapters": (file) =>
    file.setChapters([{ startTimeMs: 0, title: "One" }], {
      mp4ChapterStyle: "nero",
    }),
};

describe("a save keeps the audio of a fragmented MP4", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const saved = async (data: Uint8Array, edit: (file: AudioFile) => void) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(data.slice());
      try {
        edit(file);
        expect(file.save()).toBe(true);
        // A second save on the same handle moves them again.
        file.setProperty("comment", "x".repeat(3000));
        expect(file.save()).toBe(true);
        return new Uint8Array(file.getFileBuffer());
      } finally {
        file.dispose();
      }
    };

    for (const [layout, make] of Object.entries(LAYOUTS)) {
      for (const [name, edit] of Object.entries(EDITS)) {
        it(`[${backend}] ${layout}, with ${name}`, async () => {
          const source = make(new Uint8Array(await readFile(PATH)));
          const starts = (data: Uint8Array) =>
            moofsOf(Buffer.from(data)).map(({ start }) => start);
          const audio = audioOf(new Uint8Array(await readFile(PATH)));
          expect(audio.length).toBeGreaterThan(20_000);
          expect(audioOf(source) === audio).toBe(true);
          expect(indexOf(source)).toStrictEqual(starts(source));

          const tagged = await saved(source, edit);
          expect(tagged.length).toBeGreaterThan(source.length + 3000);
          const cleared = await saved(tagged, (file) => {
            file.removePictures();
            file.setChapters([]);
            file.setProperties({ title: [], comment: [] });
          });
          for (const data of [tagged, cleared]) {
            expect(audioOf(data) === audio, "the same samples").toBe(true);
            expect(indexOf(data)).toStrictEqual(starts(data));
          }
        });
      }
    }

    it(`[${backend}] when chapters in front of the fragments are removed`, async () => {
      const song = new Uint8Array(
        await readFile(
          join(import.meta.dirname, "test-files/mp4/kiss-snippet.m4a"),
        ),
      );
      const fixture = new Uint8Array(await readFile(PATH));
      // TagLib puts the samples of QuickTime chapters at the end of the file.
      const chapters = await saved(song, (file) =>
        file.setChapters([
          { startTimeMs: 0, title: "One" },
          { startTimeMs: 1500, title: "Two" },
        ]),
      );
      const source = arranged(fixture, (atoms) => [
        { data: Buffer.from(chapters) },
        ...atoms.filter(({ name }) => ["moof", "mdat", "mfra"].includes(name)),
      ]);
      const audio = audioOf(fixture);
      expect(audioOf(source) === audio).toBe(true);

      const out = await saved(source, (file) => {
        expect(file.getChapters()).toHaveLength(2);
        file.setChapters([]);
      });
      const count = (data: Uint8Array) =>
        atomsIn(Buffer.from(data), 0, data.length).length;
      expect(count(out)).toBe(count(source) - 1);
      expect(audioOf(out) === audio, "the same samples").toBe(true);
      expect(indexOf(out)).toStrictEqual(
        moofsOf(Buffer.from(out)).map(({ start }) => start),
      );
    });
  }
});
