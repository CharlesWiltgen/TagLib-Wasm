/**
 * Thin-11: selector precedence must be decided from independent structural
 * evidence (with metadata regions excluded from container evidence), competing
 * tracker layouts validated, and genuinely unresolved conflicts refused.
 *
 * Regressions:
 *  - TTA with "8CHN" inside its ID3v2 tag (offset 1080) stays TTA; MOD titled
 *    "TTA1..." still opens/saves as MOD at the MOD offsets
 *  - MOD titled "RIFFabcdWAVEdata" with an empty first instrument name stays
 *    MOD; a genuine WAV carrying "8CHN" at offset 1080 stays WAV
 *  - MOD titled "IMPM" with an empty first instrument name stays MOD; a
 *    genuine IT carrying "8CHN" at offset 1080 stays IT
 *  - a file that is structurally both WAV and MOD is refused, not assigned by
 *    precedence
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { InvalidFormatError } from "../src/errors.ts";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { expectRejects } from "./_assert-helpers.ts";

const MOD_FIXTURE = "tests/test-files/mod/mod-id3-title.mod";
const TTA_FIXTURE = "tests/test-files/tta/kiss-snippet.tta";
const IT_FIXTURE = "lib/taglib/tests/data/test.it";
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
type Mode = "buffer" | "path";
const MODES: readonly Mode[] = ["buffer", "path"];
const encoder = new TextEncoder();

function bytesAt(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function id3End(bytes: Uint8Array): number {
  if (bytes.length < 10 || bytesAt(bytes, 0, 3) !== "ID3") return 0;
  const size =
    ((bytes[6] & 0x7f) << 21) |
    ((bytes[7] & 0x7f) << 14) |
    ((bytes[8] & 0x7f) << 7) |
    (bytes[9] & 0x7f);
  const footer = bytes[3] === 4 && bytes[5] & 0x10 ? 10 : 0;
  return 10 + size + footer;
}

/** A valid mono PCM WAV with a zero-filled data payload. */
function zeroWav(): Uint8Array {
  const list = new Uint8Array(8 + 4);
  list.set(encoder.encode("LIST"), 0);
  new DataView(list.buffer).setUint32(4, 4, true);
  list.set(encoder.encode("INFO"), 8);
  const fmt = new Uint8Array(8 + 16);
  const fmtView = new DataView(fmt.buffer);
  fmt.set(encoder.encode("fmt "), 0);
  fmtView.setUint32(4, 16, true);
  fmtView.setUint16(8, 1, true);
  fmtView.setUint16(10, 1, true);
  fmtView.setUint32(12, 8000, true);
  fmtView.setUint32(16, 16000, true);
  fmtView.setUint16(20, 2, true);
  fmtView.setUint16(22, 16, true);
  const data = new Uint8Array(8 + 4096);
  new DataView(data.buffer).setUint32(4, 4096, true);
  data.set(encoder.encode("data"), 0);
  const bodyLength = 4 + list.length + fmt.length + data.length;
  const out = new Uint8Array(12 + list.length + fmt.length + data.length);
  const view = new DataView(out.buffer);
  out.set(encoder.encode("RIFF"), 0);
  view.setUint32(4, bodyLength, true);
  out.set(encoder.encode("WAVE"), 8);
  let at = 12;
  out.set(list, at);
  at += list.length;
  out.set(fmt, at);
  at += fmt.length;
  out.set(data, at);
  return out;
}

function wavDataPayload(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const id = bytesAt(bytes, pos, 4);
    const size = view.getUint32(pos + 4, true);
    if (id === "data") return bytes.subarray(pos + 8, pos + 8 + size);
    pos += 8 + size + (size & 1);
  }
  throw new Error("WAV has no data chunk");
}

function withTitle(source: Uint8Array, title: string): Uint8Array {
  const out = source.slice();
  out.fill(0, 0, 20);
  out.set(encoder.encode(title).subarray(0, 20), 0);
  return out;
}

function zeroFirstInstrumentName(source: Uint8Array): Uint8Array {
  const out = source.slice();
  out.fill(0, 20, 42);
  return out;
}

async function openMode(
  tl: TagLib,
  mode: Mode,
  path: string,
  bytes: Uint8Array,
): Promise<AudioFile> {
  return mode === "path" ? tl.open(path, { partial: false }) : tl.open(bytes);
}

async function readSaved(
  file: AudioFile,
  mode: Mode,
  path: string,
): Promise<Uint8Array> {
  return mode === "path"
    ? new Uint8Array(await readFile(path))
    : file.getFileBuffer();
}

describe("thin11 selector structural evidence", () => {
  for (const backend of BACKENDS) {
    for (const mode of MODES) {
      it(`[${backend}] ${mode}: TTA with 8CHN inside its ID3v2 tag stays TTA and writes through TTA`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const original = new Uint8Array(await readFile(TTA_FIXTURE));
        expect(id3End(original)).toStrictEqual(1102);
        const source = original.slice();
        source.set(encoder.encode("8CHN"), 1080);
        expect(bytesAt(source, 1102, 4)).toStrictEqual("TTA1");
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-tta-"));
        try {
          const path = join(dir, "shadowed.tta");
          if (mode === "path") await writeFile(path, source);
          const file = await openMode(tl, mode, path, source);
          let saved: Uint8Array;
          try {
            expect(file.getFormat()).toStrictEqual("TTA");
            file.tag().setTitle("TTA Kept");
            expect(file.save()).toStrictEqual(true);
            saved = await readSaved(file, mode, path);
          } finally {
            file.dispose();
          }
          expect(bytesAt(saved, 0, 3), "ID3v2 tag preserved").toStrictEqual(
            "ID3",
          );
          const audioStart = id3End(saved);
          expect(
            bytesAt(saved, audioStart, 4),
            "TTA header remains at the audio offset",
          ).toStrictEqual("TTA1");
          const reopened = await openMode(tl, mode, path, saved);
          try {
            expect(reopened.getFormat()).toStrictEqual("TTA");
            expect(reopened.tag().title).toStrictEqual("TTA Kept");
          } finally {
            reopened.dispose();
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });

      it(`[${backend}] ${mode}: MOD titled TTA1... stays MOD and saves at the MOD title offset`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const original = new Uint8Array(await readFile(MOD_FIXTURE));
        const source = withTitle(original, "TTA1abcdefghijklmnop");
        const pattern = original.slice(1084);
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-modtta-"));
        try {
          const path = join(dir, "reverse.mod");
          if (mode === "path") await writeFile(path, source);
          const file = await openMode(tl, mode, path, source);
          let saved: Uint8Array;
          try {
            expect(file.getFormat()).toStrictEqual("MOD");
            file.tag().setTitle("MOD TTA Title");
            expect(file.save()).toStrictEqual(true);
            saved = await readSaved(file, mode, path);
          } finally {
            file.dispose();
          }
          expect(
            new TextDecoder("latin1")
              .decode(saved.subarray(0, 20))
              .replace(/\0+$/, ""),
            "MOD title written at offset 0",
          ).toStrictEqual("MOD TTA Title");
          expect(bytesAt(saved, 1080, 4)).toStrictEqual("8CHN");
          expect(saved.slice(1084)).toStrictEqual(pattern);
          const reopened = await openMode(tl, mode, path, saved);
          try {
            expect(reopened.getFormat()).toStrictEqual("MOD");
            expect(reopened.tag().title).toStrictEqual("MOD TTA Title");
          } finally {
            reopened.dispose();
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });

      it(`[${backend}] ${mode}: MOD titled RIFF/WAVE with an empty instrument stays MOD and writes at offset 0`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const original = new Uint8Array(await readFile(MOD_FIXTURE));
        const source = zeroFirstInstrumentName(
          withTitle(original, "RIFFabcdWAVEdata"),
        );
        const pattern = original.slice(1084);
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-modriff-"));
        try {
          const path = join(dir, "riff.mod");
          if (mode === "path") await writeFile(path, source);
          const file = await openMode(tl, mode, path, source);
          let saved: Uint8Array;
          try {
            expect(file.getFormat()).toStrictEqual("MOD");
            file.tag().setTitle("MOD over RIFF");
            expect(file.save()).toStrictEqual(true);
            saved = await readSaved(file, mode, path);
          } finally {
            file.dispose();
          }
          expect(
            new TextDecoder("latin1")
              .decode(saved.subarray(0, 20))
              .replace(/\0+$/, ""),
          ).toStrictEqual("MOD over RIFF");
          expect(bytesAt(saved, 1080, 4)).toStrictEqual("8CHN");
          expect(saved.slice(1084)).toStrictEqual(pattern);
          const reopened = await openMode(tl, mode, path, saved);
          try {
            expect(reopened.getFormat()).toStrictEqual("MOD");
            expect(reopened.tag().title).toStrictEqual("MOD over RIFF");
          } finally {
            reopened.dispose();
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });

      it(`[${backend}] ${mode}: WAV with a tracker signature at offset 1080 stays WAV and saves through WAV`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const original = zeroWav();
        expect(bytesAt(original, 0, 4)).toStrictEqual("RIFF");
        expect(
          original[950],
          "MOD song length byte must be invalid",
        ).toStrictEqual(0);
        const source = original.slice();
        source.set(encoder.encode("8CHN"), 1080);
        expect(bytesAt(source, 1080, 4)).toStrictEqual("8CHN");
        const payload = wavDataPayload(source);
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-wavmod-"));
        try {
          const path = join(dir, "reverse.wav");
          if (mode === "path") await writeFile(path, source);
          const file = await openMode(tl, mode, path, source);
          let saved: Uint8Array;
          try {
            expect(file.getFormat()).toStrictEqual("WAV");
            file.tag().setTitle("WAV Kept");
            expect(file.save()).toStrictEqual(true);
            saved = await readSaved(file, mode, path);
          } finally {
            file.dispose();
          }
          expect(bytesAt(saved, 0, 4)).toStrictEqual("RIFF");
          expect(bytesAt(saved, 8, 4)).toStrictEqual("WAVE");
          expect(
            wavDataPayload(saved),
            "WAV audio payload unchanged",
          ).toStrictEqual(payload);
          const reopened = await openMode(tl, mode, path, saved);
          try {
            expect(reopened.getFormat()).toStrictEqual("WAV");
            expect(reopened.tag().title).toStrictEqual("WAV Kept");
          } finally {
            reopened.dispose();
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });

      it(`[${backend}] ${mode}: MOD titled IMPM with an empty first instrument stays MOD and writes at offset 0`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const original = new Uint8Array(await readFile(MOD_FIXTURE));
        const source = zeroFirstInstrumentName(withTitle(original, "IMPM"));
        const pattern = original.slice(1084);
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-modit-"));
        try {
          const path = join(dir, "impm.mod");
          if (mode === "path") await writeFile(path, source);
          const file = await openMode(tl, mode, path, source);
          let saved: Uint8Array;
          try {
            expect(file.getFormat()).toStrictEqual("MOD");
            file.tag().setTitle("MOD IMPM");
            expect(file.save()).toStrictEqual(true);
            saved = await readSaved(file, mode, path);
          } finally {
            file.dispose();
          }
          expect(
            new TextDecoder("latin1")
              .decode(saved.subarray(0, 20))
              .replace(/\0+$/, ""),
          ).toStrictEqual("MOD IMPM");
          expect(bytesAt(saved, 1080, 4)).toStrictEqual("8CHN");
          expect(saved.slice(1084)).toStrictEqual(pattern);
          const reopened = await openMode(tl, mode, path, saved);
          try {
            expect(reopened.getFormat()).toStrictEqual("MOD");
            expect(reopened.tag().title).toStrictEqual("MOD IMPM");
          } finally {
            reopened.dispose();
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });

      it(`[${backend}] ${mode}: IT carrying a tracker signature at offset 1080 stays IT and writes at the IT title offset`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const base = new Uint8Array(await readFile(IT_FIXTURE));
        const source = new Uint8Array(2048);
        source.set(base, 0);
        source.set(encoder.encode("8CHN"), 1080);
        const dir = await mkdtemp(join(tmpdir(), "taglib-thin11-itmod-"));
        try {
          const path = join(dir, "reverse.it");
          if (mode === "path") await writeFile(path, source);
          const file = await openMode(tl, mode, path, source);
          let saved: Uint8Array;
          try {
            expect(file.getFormat()).toStrictEqual("IT");
            file.tag().setTitle("IT Kept");
            expect(file.save()).toStrictEqual(true);
            saved = await readSaved(file, mode, path);
          } finally {
            file.dispose();
          }
          expect(bytesAt(saved, 0, 4)).toStrictEqual("IMPM");
          expect(
            new TextDecoder("latin1")
              .decode(saved.subarray(4, 30))
              .replace(/\0+$/, ""),
            "IT title written at offset 4",
          ).toStrictEqual("IT Kept");
          expect(bytesAt(saved, 1080, 4)).toStrictEqual("8CHN");
          const reopened = await openMode(tl, mode, path, saved);
          try {
            expect(reopened.getFormat()).toStrictEqual("IT");
            expect(reopened.tag().title).toStrictEqual("IT Kept");
          } finally {
            reopened.dispose();
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });
    }

    it(`[${backend}] buffer: a structurally valid WAV and MOD conflict is refused`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(MOD_FIXTURE));
      const conflict = withTitle(original, "RIFFabcdWAVEdata");
      // 20-byte title: RIFF + size(abcd) + WAVE + "data" chunk with size 4.
      conflict.set(new Uint8Array([4, 0, 0, 0]), 16);
      await expectRejects(() => tl.open(conflict), InvalidFormatError);
    });
  }
});
