/**
 * An MP4 in which TagLib cannot find every part is not written (taglib-mfmy.74).
 * QuickTime may end a track's user data with four zeros. TagLib takes them for an atom
 * up to the end of the file and sees nothing behind it. A tag that then moves the audio
 * leaves the positions of the hidden tracks as they were, and their audio is lost.
 *
 * When such a file can be saved with its tags and audio, TagLib has learned to read it:
 * remove hides_mp4_parts() in src/capi/taglib_mp4_fragments.h.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { FileOperationError } from "../src/errors.ts";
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

describe("an MP4 with parts that TagLib cannot find", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (data: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(data.slice());

    it(`[${backend}] is refused by a save, and stays as it is`, async () => {
      const source = await trackData(ZEROS);
      const file = await open(source);
      try {
        // Without an edit there is nothing to write.
        expect(file.save()).toBe(true);
        file.setProperty("title", "New");
        expect(() => file.save()).toThrow(FileOperationError);
        expect(() => file.save()).toThrow(/QuickTime/);
        expect(Buffer.from(file.getFileBuffer()).equals(source)).toBe(true);
        expect(file.getProperty("title")).toStrictEqual(["New"]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] is refused when only its audio is hidden`, async () => {
      const file = await open(await audioHidden());
      file.setProperty("title", "New");
      expect(() => file.save()).toThrow(FileOperationError);
      file.dispose();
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
