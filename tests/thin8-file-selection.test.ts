/**
 * Thin-8: one content-first native selection routine for both bindings.
 *
 * Regressions:
 *  - a real MOD whose 20-byte title starts with "ID3" must stay a MOD through
 *    two saves (the speculative ID3 prefix must not beat the signature at 1080)
 *  - Ogg Vorbis carrying "OpusHead" in an early comment must stay Vorbis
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
  const tl = await TagLib.initialize({ forceWasmType: backend });
  const source = new Uint8Array(await readFile(fixture));
  if (mode === "buffer") {
    const file = await tl.open(source);
    try {
      await run(file, undefined);
    } finally {
      file.dispose();
    }
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "taglib-thin8-select-"));
  const path = join(dir, `fixture${extname(fixture)}`);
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
  }
});
