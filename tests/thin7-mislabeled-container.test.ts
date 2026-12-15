/**
 * Thin-7: recognized content selects the native TagLib file class for path and
 * buffer opens. A WAV recording mislabeled `.mp3` must open as WAV, save
 * through the WAV writer, and keep its RIFF container and audio payload intact.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/** The payload bytes of the WAV `data` chunk. */
function wavDataChunk(bytes: Uint8Array): Uint8Array {
  expect(asciiAt(bytes, 0, 4), "RIFF magic").toStrictEqual("RIFF");
  expect(asciiAt(bytes, 8, 4), "WAVE form").toStrictEqual("WAVE");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const id = asciiAt(bytes, pos, 4);
    const size = view.getUint32(pos + 4, true);
    if (id === "data") return bytes.subarray(pos + 8, pos + 8 + size);
    pos += 8 + size + (size & 1);
  }
  throw new Error("WAV fixture has no data chunk");
}

describe("content-first native file class selection", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] saving a WAV named .mp3 keeps the RIFF container and audio payload`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-mislabel-"));
      const path = join(dir, "recording.mp3");
      const original = new Uint8Array(await readFile(FIXTURE_PATH.wav));
      await writeFile(path, original);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      try {
        const file = await tl.open(path, { partial: false });
        let saved: Uint8Array;
        try {
          expect(file.getFormat()).toStrictEqual("WAV");
          file.tag().setTitle("Mislabeled WAV");
          expect(file.save()).toStrictEqual(true);
          saved = new Uint8Array(await readFile(path));
        } finally {
          file.dispose();
        }
        expect(
          asciiAt(saved, 0, 4),
          "saved WAV starts with RIFF",
        ).toStrictEqual("RIFF");
        expect(asciiAt(saved, 8, 4), "saved WAV keeps WAVE").toStrictEqual(
          "WAVE",
        );
        expect(wavDataChunk(saved), "audio payload intact").toStrictEqual(
          wavDataChunk(original),
        );

        const reopened = await tl.open(path, { partial: false });
        try {
          expect(reopened.getFormat()).toStrictEqual("WAV");
          expect(reopened.tag().title).toStrictEqual("Mislabeled WAV");
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] a NamedAudioInput WAV named .mp3 saves through the WAV writer`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(FIXTURE_PATH.wav));
      const file = await tl.open({
        name: "recording.mp3",
        data: original.slice(),
      });
      let saved: Uint8Array;
      try {
        expect(file.getFormat()).toStrictEqual("WAV");
        file.tag().setTitle("Mislabeled Buffer");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(asciiAt(saved, 0, 4)).toStrictEqual("RIFF");
      expect(wavDataChunk(saved)).toStrictEqual(wavDataChunk(original));
    });

    it(`[${backend}] ordinary WAV and MP3 paths still round-trip`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const [format, ext] of [
        ["wav", ".wav"],
        ["mp3", ".mp3"],
      ] as const) {
        const dir = await mkdtemp(join(tmpdir(), "taglib-normal-"));
        const path = join(dir, `recording${ext}`);
        await writeFile(
          path,
          new Uint8Array(await readFile(FIXTURE_PATH[format])),
        );
        try {
          const file = await tl.open(path, { partial: false });
          try {
            expect(file.getFormat()).toStrictEqual(format.toUpperCase());
            file.tag().setTitle(`Normal ${format}`);
            expect(file.save()).toStrictEqual(true);
          } finally {
            file.dispose();
          }
          const reopened = await tl.open(path, { partial: false });
          try {
            expect(reopened.tag().title).toStrictEqual(`Normal ${format}`);
          } finally {
            reopened.dispose();
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });
  }
});
