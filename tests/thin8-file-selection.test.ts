/**
 * Thin-8: native selection delegates content detection to TagLib as-is (no
 * wrapper probe guards) and resolves trackers by filename extension only.
 *
 * Regressions:
 *  - a MOD with a .mod filename hint whose title starts with "ID3" stays MOD
 *    through two saves
 *  - Ogg Vorbis carrying "OpusHead" in an early comment stays Vorbis
 *  - FLAC 1.1.0/1.1.1 legacy Ogg FLAC (packet 0 "fLaC", packet 1 STREAMINFO)
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
type Mode = "buffer" | "path";
const MODES: readonly Mode[] = ["buffer", "path"];

const FIXTURE = {
  mod: "tests/test-files/mod/mod-id3-title.mod",
  vorbis: "tests/test-files/ogg/vorbis-opushead-comment.ogg",
  legacyOggFlac: "tests/test-files/oga/legacy-ogg-flac.oga",
} as const;

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

async function withOpen(
  backend: Backend,
  fixture: string,
  mode: Mode,
  run: (file: AudioFile, path: string | undefined) => Promise<void>,
): Promise<void> {
  const source = new Uint8Array(await readFile(fixture));
  const ext = extname(fixture);
  const tl = await TagLib.initialize({ forceWasmType: backend });
  if (mode === "buffer") {
    // Named buffer: the filename hint supplies the tracker extension, as a
    // browser File's .name does.
    const file = await tl.open({ name: `fixture${ext}`, data: source });
    try {
      await run(file, undefined);
    } finally {
      file.dispose();
    }
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "taglib-thin8-select-"));
  const path = join(dir, `fixture${ext}`);
  await writeFile(path, source);
  try {
    const file = await tl.open(path, { partial: false });
    try {
      await run(file, path);
    } finally {
      file.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The metadata-only MP4 fixture with its trailing moov moved past 4096 bytes. */
async function mp4WithTrailingMoovBeyond4096(): Promise<Uint8Array> {
  const base = new Uint8Array(
    await readFile("tests/test-files/mp4/synth-multi-mdat.mp4"),
  );
  const moovAt = 0x88;
  const freeSize = 5000;
  const free = new Uint8Array(freeSize);
  new DataView(free.buffer).setUint32(0, freeSize, false);
  free.set(new TextEncoder().encode("free"), 4);
  const out = new Uint8Array(base.length + freeSize);
  out.set(base.subarray(0, moovAt), 0);
  out.set(free, moovAt);
  out.set(base.subarray(moovAt), moovAt + freeSize);
  return out;
}

describe("content-first native file class selection", () => {
  for (const backend of BACKENDS) {
    for (const mode of MODES) {
      it(`[${backend}] ${mode}: MOD titled "ID3" saves twice without corrupting the module`, async () => {
        const original = new Uint8Array(await readFile(FIXTURE.mod));
        expect(
          asciiAt(original, 0, 3),
          "fixture title starts with ID3",
        ).toStrictEqual("ID3");
        const pattern = original.slice(1084);
        await withOpen(backend, FIXTURE.mod, mode, async (file, path) => {
          expect(file.getFormat()).toStrictEqual("MOD");
          file.tag().setTitle("ID3 title updated");
          expect(file.save()).toStrictEqual(true);
          const first =
            mode === "path"
              ? new Uint8Array(await readFile(path!))
              : file.getFileBuffer();
          expect(
            asciiAt(first, 1080, 4),
            "first save keeps 8CHN",
          ).toStrictEqual("8CHN");
          expect(
            first.slice(1084),
            "first save keeps pattern bytes",
          ).toStrictEqual(pattern);

          expect(file.save()).toStrictEqual(true);
          const second =
            mode === "path"
              ? new Uint8Array(await readFile(path!))
              : file.getFileBuffer();
          expect(
            asciiAt(second, 1080, 4),
            "second save keeps 8CHN",
          ).toStrictEqual("8CHN");
          expect(
            second.slice(1084),
            "second save keeps pattern bytes",
          ).toStrictEqual(pattern);
          expect(file.getFormat()).toStrictEqual("MOD");
        });
      });

      it(`[${backend}] ${mode}: MOD titles matching permissive probes keep MOD through two saves`, async () => {
        const original = new Uint8Array(await readFile(FIXTURE.mod));
        const pattern = original.slice(1084);
        await withOpen(backend, FIXTURE.mod, mode, async (file, path) => {
          expect(file.getFormat()).toStrictEqual("MOD");
          for (const title of ["TTA", "MAC ", "MPCKSH"]) {
            file.tag().setTitle(title);
            expect(
              file.save(),
              `save title ${JSON.stringify(title)}`,
            ).toStrictEqual(true);
            const first =
              mode === "path"
                ? new Uint8Array(await readFile(path!))
                : file.getFileBuffer();
            expect(
              asciiAt(first, 1080, 4),
              `${title}: first save keeps 8CHN`,
            ).toStrictEqual("8CHN");
            expect(first.slice(1084)).toStrictEqual(pattern);
            expect(
              file.getFormat(),
              `${title}: reparse retained MOD`,
            ).toStrictEqual("MOD");
            expect(file.save(), `${title}: second save`).toStrictEqual(true);
            const second =
              mode === "path"
                ? new Uint8Array(await readFile(path!))
                : file.getFileBuffer();
            expect(
              asciiAt(second, 1080, 4),
              `${title}: second save keeps 8CHN`,
            ).toStrictEqual("8CHN");
            expect(second.slice(1084)).toStrictEqual(pattern);
            expect(file.getFormat()).toStrictEqual("MOD");
          }
        });
      });
    }

    it(`[${backend}] Ogg Vorbis with OpusHead in an early comment stays Vorbis`, async () => {
      const bytes = new Uint8Array(await readFile(FIXTURE.vorbis));
      const text = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
      expect(
        text.includes("OpusHead"),
        "fixture has OpusHead in first 200 bytes",
      ).toStrictEqual(true);
      await withOpen(backend, FIXTURE.vorbis, "buffer", async (file) => {
        expect(file.getFormat()).toStrictEqual("OGG");
        expect(file.audioProperties()?.codec).toStrictEqual("Vorbis");
        expect(file.tag().title).toStrictEqual("Kiss");
      });
    });

    it(`[${backend}] legacy FLAC 1.1.0/1.1.1 Ogg FLAC opens as OggFLAC`, async () => {
      await withOpen(backend, FIXTURE.legacyOggFlac, "buffer", async (file) => {
        expect(file.getFormat()).toStrictEqual("OggFLAC");
        expect(file.audioProperties()?.codec).toStrictEqual("FLAC");
        expect(file.audioProperties()?.isLossless).toStrictEqual(true);
      });
    });

    it(`[${backend}] path and buffer agree on metadata-only MP4 with moov past 4096 bytes`, async () => {
      const bytes = await mp4WithTrailingMoovBeyond4096();
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const bufferFile = await tl.open(bytes);
      try {
        expect(bufferFile.getFormat()).toStrictEqual("MP4");
        expect(bufferFile.audioProperties()?.sampleRate).toStrictEqual(0);
        expect(bufferFile.audioProperties()?.durationMs).toStrictEqual(0);
      } finally {
        bufferFile.dispose();
      }
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin8-mp4-"));
      const path = join(dir, "metadata-only.mp4");
      await writeFile(path, bytes);
      try {
        const pathFile = await tl.open(path, { partial: false });
        try {
          expect(pathFile.getFormat()).toStrictEqual("MP4");
          expect(pathFile.audioProperties()?.sampleRate).toStrictEqual(0);
          expect(pathFile.audioProperties()?.durationMs).toStrictEqual(0);
        } finally {
          pathFile.dispose();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
