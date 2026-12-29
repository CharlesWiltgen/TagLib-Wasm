/**
 * QuickTime may end a track's user data with four zeros. TagLib 2.3.2 takes them for an
 * atom up to the end of the file and sees nothing behind it: a tag that then moves the
 * audio leaves the positions of the hidden tracks as they were, and their audio is lost
 * (taglib-mfmy.74). Our fix for it (TagLib #1511) is in lib/taglib.
 *
 * A compressed moov, an old QuickTime form, still hides everything (taglib-mfmy.76), so
 * such a file is not written.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { withCode } from "./_assert-helpers.ts";
import { TagLib } from "../src/taglib.ts";

const ZEROS = Buffer.alloc(4);

function atom(name: string, ...content: Uint8Array[]): Buffer {
  const body = Buffer.concat(content);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(name, 4, "latin1");
  return Buffer.concat([head, body]);
}

function atomsIn(file: Buffer): { name: string; data: Buffer }[] {
  const atoms: { name: string; data: Buffer }[] = [];
  for (let at = 0; at < file.length;) {
    const size = file.readUInt32BE(at);
    const name = file.toString("latin1", at + 4, at + 8);
    atoms.push({ name, data: file.subarray(at, at + size) });
    at += size;
  }
  return atoms;
}

/**
 * An M4A whose moov, behind the audio, has `change` applied to its parts. Something
 * follows it: zeros at the very end of a file keep TagLib from opening it at all.
 */
async function withMoov(
  change: (part: { name: string; data: Buffer }) => Buffer,
): Promise<Uint8Array> {
  const path = join(import.meta.dirname, "test-files/mp4/kiss-snippet.m4a");
  const atoms = atomsIn(await readFile(path));
  expect(atoms.at(-1)?.name).toBe("moov");
  return new Uint8Array(
    Buffer.concat([
      ...atoms.map(({ name, data }) =>
        name === "moov"
          ? atom("moov", ...atomsIn(data.subarray(8)).map(change))
          : data,
      ),
      atom("free", Buffer.alloc(16)),
    ]),
  );
}

const name = atom("name", Buffer.from("Track"));
const trackData = (end: Buffer) =>
  withMoov((part) =>
    part.name === "trak"
      ? atom("trak", part.data.subarray(8), atom("udta", name, end))
      : part.data,
  );

/** The tag first, then the track as `change` makes it, then empty space. */
async function withTagInFront(
  change: (parts: { name: string; data: Buffer }[]) => Buffer[],
): Promise<Uint8Array> {
  let tag: Buffer = Buffer.alloc(0);
  await withMoov(({ name: own, data }) => {
    if (own === "udta") tag = data;
    return data;
  });
  return withMoov(({ name: own, data }) => {
    if (own === "udta") return atom("free", Buffer.alloc(8));
    if (own !== "trak") return data;
    return Buffer.concat([
      tag,
      atom("trak", ...change(atomsIn(data.subarray(8)))),
    ]);
  });
}

const terminated = atom("udta", name, ZEROS);

/** What says where the audio is stands behind the zeros. */
const audioHidden = () =>
  withTagInFront((parts) =>
    parts.flatMap(({ name: own, data }) =>
      own === "mdia" ? [terminated, data] : [data],
    ),
  );

/** Only the empty space does. */
const onlyPaddingHidden = () =>
  withTagInFront((parts) => [...parts.map(({ data }) => data), terminated]);

/** The whole moov compressed, in front of the audio: QuickTime File Format, cmov. */
async function compressedMoov(): Promise<Uint8Array> {
  const file = Buffer.from(await withMoov(({ data }) => data));
  const parts = atomsIn(file).filter((part) => part.name !== "free");
  const front = parts.filter((part) => part.name === "ftyp");
  const rest = parts.filter(
    ({ name: own }) => own !== "ftyp" && own !== "moov",
  );
  const moov = parts.find((part) => part.name === "moov")?.data;
  if (moov === undefined) throw new Error("the source has no moov");
  const length = Buffer.concat(front.map(({ data }) => data)).length;
  const before = file.indexOf(rest[0].data);
  const wrapped = (inner: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(inner.length);
    // One length for any content, so that the audio's place is known beforehand.
    const packed = Buffer.alloc(inner.length + 100);
    deflateSync(inner).copy(packed);
    return atom(
      "moov",
      atom(
        "cmov",
        atom("dcom", Buffer.from("zlib")),
        atom("cmvd", size, packed),
      ),
    );
  };
  const moved = Buffer.from(moov);
  const table = moved.indexOf("stco") + 4;
  const by = length + wrapped(moov).length - before;
  for (let i = 0; i < moved.readUInt32BE(table + 4); i++) {
    const at = table + 8 + 4 * i;
    moved.writeUInt32BE(moved.readUInt32BE(at) + by, at);
  }
  return new Uint8Array(
    Buffer.concat([
      ...front.map(({ data }) => data),
      wrapped(moved),
      ...rest.map(({ data }) => data),
    ]),
  );
}

/** The bytes at each position that the file states for its audio. */
function chunkStarts(file: Buffer): Buffer {
  const table = file.indexOf("stco") + 8;
  return Buffer.concat(
    Array.from({ length: file.readUInt32BE(table) }, (_, i) => {
      const at = file.readUInt32BE(table + 4 + 4 * i);
      return file.subarray(at, at + 64);
    }),
  );
}

describe("an MP4 with parts that TagLib cannot find", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (data: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(data.slice());

    it(`[${backend}] is saved with its audio when user data ends in zeros`, async () => {
      for (const source of [await trackData(ZEROS), await audioHidden()]) {
        const file = await open(source);
        const shown = file.getProperty("artist");
        file.setProperty("title", "New".repeat(1000));
        expect(file.save()).toBe(true);
        const saved = Buffer.from(file.getFileBuffer());
        file.dispose();
        const again = await open(saved);
        expect([
          shown,
          again.getProperty("title"),
          chunkStarts(saved).equals(chunkStarts(Buffer.from(source))),
          saved.includes(terminated),
        ]).toStrictEqual([["Prince"], ["New".repeat(1000)], true, true]);
        again.dispose();
      }
    });

    it(`[${backend}] is refused when its moov is compressed`, async () => {
      const source = await compressedMoov();
      const file = await open(source);
      file.setProperty("title", "New".repeat(1000));
      expect(() => file.save()).toThrow(
        /^unreadable-mp4-parts: The save was refused: .*compressed/,
      );
      expect(Buffer.from(file.getFileBuffer()).equals(source)).toBe(true);
      file.dispose();
    });

    // A part without a size goes up to the end of its parent, and takes in the positions.
    it(`[${backend}] is refused when a part without a size hides the positions`, async () => {
      const source = await withMoov(({ name, data }) => {
        const part = Buffer.from(data);
        if (name === "trak") part.writeUInt32BE(0, part.indexOf("dinf") - 4);
        return part;
      });
      using file = await open(source);
      file.setProperty("title", "New".repeat(1000));
      expect(() => file.save()).toThrow(/^unreadable-mp4-parts: /);
      expect(Buffer.from(file.getFileBuffer()).equals(source)).toBe(true);
    });

    it(`[${backend}] is saved when a last part without a size hides nothing`, async () => {
      const last = atom("free", Buffer.alloc(20));
      last.writeUInt32BE(0, 0);
      const source = await withMoov(({ name, data }) =>
        name === "udta" ? Buffer.concat([data, last]) : data,
      );
      using file = await open(source);
      file.setProperty("title", "New".repeat(1000));
      expect(file.save()).toBe(true);
      const saved = Buffer.from(file.getFileBuffer());
      expect(chunkStarts(saved).equals(chunkStarts(Buffer.from(source)))).toBe(
        true,
      );
    });

    it(`[${backend}] is saved when its moov has nothing but zeros`, async () => {
      const source = await readFile(
        join(import.meta.dirname, "test-files/mp4/synth-multi-mdat.mp4"),
      );
      using file = await open(source);
      file.setProperty("title", "New");
      expect(file.save()).toBe(true);
      using again = await open(file.getFileBuffer());
      expect(again.getProperty("title")).toStrictEqual(["New"]);
    });

    it(`[${backend}] is saved when the zeros hide nothing that matters`, async () => {
      const sources = [
        await onlyPaddingHidden(),
        await trackData(Buffer.alloc(0)),
        await withMoov(({ name, data }) =>
          name === "udta" ? atom("udta", data.subarray(8), ZEROS) : data,
        ),
      ];
      for (const source of sources) {
        const file = await open(source);
        expect(file.getProperty("title")).toBeDefined();
        file.setProperty("title", "New");
        expect(file.save()).toBe(true);
        const again = await open(file.getFileBuffer());
        expect(again.getProperty("title")).toStrictEqual(["New"]);
        again.dispose();
        file.dispose();
      }
    });
  }
});
