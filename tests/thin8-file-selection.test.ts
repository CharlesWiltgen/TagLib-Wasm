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
// "named" is a buffer with a filename hint, as a browser File or a
// NamedAudioInput carries; "buffer" has no name at all.
type Mode = "buffer" | "named" | "path";
const MODES: readonly Mode[] = ["buffer", "named", "path"];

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
  return withContent(
    backend,
    new Uint8Array(await readFile(fixture)),
    extname(fixture),
    mode,
    run,
  );
}

async function withContent(
  backend: Backend,
  source: Uint8Array,
  ext: string,
  mode: Mode,
  run: (file: AudioFile, path: string | undefined) => Promise<void>,
): Promise<void> {
  const tl = await TagLib.initialize({ forceWasmType: backend });
  if (mode !== "path") {
    const file = await tl.open(
      mode === "named" ? { name: `fixture${ext}`, data: source } : source,
    );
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

/** A valid mono PCM WAV whose INFO comment holds an incidental "MAC " marker. */
function wavWithInfoComment(text: string): Uint8Array {
  const enc = new TextEncoder().encode(text);
  const pad = enc.length & 1 ? 1 : 0;
  const infoPayload = 4 + 8 + enc.length + pad;
  const list = new Uint8Array(8 + infoPayload);
  const listView = new DataView(list.buffer);
  list.set(new TextEncoder().encode("LIST"), 0);
  listView.setUint32(4, infoPayload, true);
  list.set(new TextEncoder().encode("INFO"), 8);
  list.set(new TextEncoder().encode("ICMT"), 12);
  listView.setUint32(16, enc.length, true);
  list.set(enc, 20);
  const fmt = new Uint8Array(8 + 16);
  const fmtView = new DataView(fmt.buffer);
  fmt.set(new TextEncoder().encode("fmt "), 0);
  fmtView.setUint32(4, 16, true);
  fmtView.setUint16(8, 1, true);
  fmtView.setUint16(10, 1, true);
  fmtView.setUint32(12, 8000, true);
  fmtView.setUint32(16, 16000, true);
  fmtView.setUint16(20, 2, true);
  fmtView.setUint16(22, 16, true);
  const data = new Uint8Array(8 + 8000);
  new DataView(data.buffer).setUint32(4, 8000, true);
  data.set(new TextEncoder().encode("data"), 0);
  const bodyLength = 4 + list.length + fmt.length + data.length;
  const out = new Uint8Array(12 + list.length + fmt.length + data.length);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, bodyLength, true);
  out.set(new TextEncoder().encode("WAVE"), 8);
  let at = 12;
  out.set(list, at);
  at += list.length;
  out.set(fmt, at);
  at += fmt.length;
  out.set(data, at);
  return out;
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
      (mode === "buffer" ? it.fails : it)(
        `[${backend}] ${mode}: MOD titled "ID3" saves twice without corrupting the module${mode === "buffer" ? " [taglib-mfmy.2 1a]" : ""}`,
        async () => {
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
        },
      );

      (mode === "buffer" ? it.fails : it)(
        `[${backend}] ${mode}: MOD titles matching permissive probes keep MOD through two saves${mode === "buffer" ? " [taglib-mfmy.2 1a]" : ""}`,
        async () => {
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
        },
      );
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

    for (const mode of MODES) {
      it.fails(`[${backend}] ${mode}: WAV with an incidental MAC marker in INFO stays WAV [taglib-mfmy.2 1a]`, async () => {
        const bytes = wavWithInfoComment("FLEETWOOD MAC LIVE");
        expect(bytes.length > 1024).toStrictEqual(true);
        await withContent(backend, bytes, ".wav", mode, async (file, path) => {
          expect(file.getFormat()).toStrictEqual("WAV");
          expect(file.audioProperties()?.sampleRate).toStrictEqual(8000);
          file.tag().setTitle("Kept WAV");
          expect(file.save()).toStrictEqual(true);
          const first =
            mode === "path"
              ? new Uint8Array(await readFile(path!))
              : file.getFileBuffer();
          expect(asciiAt(first, 0, 4)).toStrictEqual("RIFF");
          expect(asciiAt(first, 8, 4)).toStrictEqual("WAVE");
          expect(file.getFormat()).toStrictEqual("WAV");
          expect(file.save()).toStrictEqual(true);
          const second =
            mode === "path"
              ? new Uint8Array(await readFile(path!))
              : file.getFileBuffer();
          expect(asciiAt(second, 0, 4)).toStrictEqual("RIFF");
          expect(file.getFormat()).toStrictEqual("WAV");
        });
      });
    }

    it.fails(`[${backend}] every upstream MOD signature selects MOD [taglib-mfmy.2 1a]`, async () => {
      const original = new Uint8Array(await readFile(FIXTURE.mod));
      const signatures: ReadonlyArray<readonly [string, number]> = [
        ["M.K.", 4],
        ["M!K!", 4],
        ["M&K!", 4],
        ["N.T.", 4],
        ["CD81", 8],
        ["OKTA", 8],
        ["FLT4", 4],
        ["TDZ4", 4],
        ["4CHN", 4],
        ["6CHN", 6],
        ["8CHN", 8],
        ["10CH", 10],
        ["16CN", 16],
      ];
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const [signature, channels] of signatures) {
        // A valid one-pattern module with the declared channel count:
        // header/orders (1084) + 64 rows * channels * 4 bytes.
        const minimum = 1084 + 64 * channels * 4;
        const bytes = new Uint8Array(Math.max(original.length, minimum));
        bytes.set(original);
        bytes.set(new TextEncoder().encode(signature), 1080);
        const file = await tl.open(bytes);
        try {
          expect(file.getFormat(), `signature ${signature}`).toStrictEqual(
            "MOD",
          );
        } finally {
          file.dispose();
        }
      }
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
