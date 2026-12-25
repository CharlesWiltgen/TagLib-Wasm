/**
 * File-class selection delegates to TagLib.
 *
 * Content detection is TagLib's own probe list (FileRef::detectByContent's
 * format classes and order: isSupported() + a valid parse) run over the
 * content-first stream, so a mislabeled extension never selects the writer
 * ahead of recognizable content. Trackers - the only classes TagLib has no
 * content detector for - are resolved by extension or fixed-offset signature,
 * then TagLib's extension list, then a tag-only MPEG stream.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { expectRejects } from "./_assert-helpers.ts";

const MOD_FIXTURE = "tests/test-files/mod/mod-id3-title.mod";
const TTA_FIXTURE = "tests/test-files/tta/kiss-snippet.tta";
const IT_FIXTURE = "lib/taglib/tests/data/test.it";
const BACKENDS = ["wasi", "emscripten"] as const;
// "named" is a buffer with a filename hint, as a browser File or a
// NamedAudioInput carries; "buffer" has no name at all.
type Mode = "buffer" | "named" | "path";
const MODES: readonly Mode[] = ["buffer", "named", "path"];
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

async function openMode(
  tl: TagLib,
  mode: Mode,
  path: string,
  bytes: Uint8Array,
): Promise<AudioFile> {
  if (mode === "path") return tl.open(path, { partial: false });
  return mode === "named"
    ? tl.open({ name: path, data: bytes })
    : tl.open(bytes);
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

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "taglib-select-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("file-class selection delegates to TagLib detection", () => {
  for (const backend of BACKENDS) {
    for (const mode of MODES) {
      it(`[${backend}] ${mode}: TTA with 8CHN inside its ID3v2 tag stays TTA and writes through TTA`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const original = new Uint8Array(await readFile(TTA_FIXTURE));
        expect(id3End(original)).toStrictEqual(1102);
        const source = original.slice();
        source.set(encoder.encode("8CHN"), 1080);
        expect(bytesAt(source, 1102, 4)).toStrictEqual("TTA1");
        await withTempDir(async (dir) => {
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
        });
      });

      it(`[${backend}] ${mode}: WAV with a tracker signature at offset 1080 stays WAV and saves through WAV`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const original = zeroWav();
        expect(bytesAt(original, 0, 4)).toStrictEqual("RIFF");
        const source = original.slice();
        source.set(encoder.encode("8CHN"), 1080);
        expect(bytesAt(source, 1080, 4)).toStrictEqual("8CHN");
        const payload = wavDataPayload(source);
        await withTempDir(async (dir) => {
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
        });
      });

      it(`[${backend}] ${mode}: IT carrying a tracker signature at offset 1080 stays IT and writes at the IT title offset`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const base = new Uint8Array(await readFile(IT_FIXTURE));
        const source = new Uint8Array(2048);
        source.set(base, 0);
        source.set(encoder.encode("8CHN"), 1080);
        await withTempDir(async (dir) => {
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
        });
      });
    }

    it(`[${backend}] a tracker opens by extension or by its fixed-offset signature`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(MOD_FIXTURE));
      await withTempDir(async (dir) => {
        const path = join(dir, "signature.mod");
        await writeFile(path, original);
        const byPath = await tl.open(path, { partial: false });
        try {
          expect(byPath.getFormat()).toStrictEqual("MOD");
        } finally {
          byPath.dispose();
        }
        const bySignature = await tl.open(original);
        try {
          expect(bySignature.getFormat()).toStrictEqual("MOD");
        } finally {
          bySignature.dispose();
        }
      });
    });

    it(`[${backend}] a tracker opens by extension only`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(MOD_FIXTURE));
      await withTempDir(async (dir) => {
        const path = join(dir, "signature.mod");
        await writeFile(path, original);
        const byPath = await tl.open(path, { partial: false });
        try {
          expect(byPath.getFormat()).toStrictEqual("MOD");
        } finally {
          byPath.dispose();
        }
        const byName = await tl.open({
          name: "signature.mod",
          data: original,
        });
        try {
          expect(byName.getFormat()).toStrictEqual("MOD");
        } finally {
          byName.dispose();
        }
      });
    });

    // TagLib's TrueAudio probe matches the "TTA1" title prefix, but the MOD
    // signature at offset 1080 is the stronger evidence (D1). Saving the file as
    // TTA prepends an ID3v2 header and corrupts the module.
    it(`[${backend}] a MOD titled "TTA1" stays MOD and saves without corrupting the module`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(MOD_FIXTURE));
      const source = withTitle(original, "TTA1abcdefghijklmnop");
      const file = await tl.open(source);
      try {
        expect(file.getFormat()).toStrictEqual("MOD");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(bytesAt(saved, 0, 4)).toStrictEqual("TTA1");
        expect(saved.length).toStrictEqual(source.length);
      } finally {
        file.dispose();
      }
    });
  }
});

// Owner decision D1: nameless content that is a valid file of two formats is
// a genuine tie. It is reported as a typed error naming the remedy, never
// settled by a fixed preference; a filename's extension decides.
describe("a genuine content tie (D1)", () => {
  /** test.xm with byte 28 = 0x1A, byte 29 = 16 and "SCRM" at 44: XM and S3M. */
  async function xmS3mPolyglot(): Promise<Uint8Array> {
    const bytes = new Uint8Array(
      await readFile("lib/taglib/tests/data/test.xm"),
    );
    bytes[28] = 0x1a;
    bytes[29] = 16;
    bytes.set(encoder.encode("SCRM"), 44);
    return bytes;
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] a nameless polyglot is refused with a typed tie error`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      await expectRejects(
        async () => tl.open(await xmS3mPolyglot()),
        "AMBIGUOUS_FORMAT",
        "It is a valid S3M and XM file, and no file name extension chooses between them. Open it by path, or as { name, data } with its file name.",
      );
    });

    for (const [name, format] of [
      ["tie.xm", "XM"],
      ["tie.s3m", "S3M"],
    ] as const) {
      it(`[${backend}] the name ${name} breaks the tie as ${format}`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open({ name, data: await xmS3mPolyglot() });
        try {
          expect(file.getFormat()).toStrictEqual(format);
        } finally {
          file.dispose();
        }
      });
    }
  }
});

// A filename outranks weaker content evidence (D1): an MPEG stream whose
// audio happens to hold a MOD signature at offset 1080 and an order table
// that fits stays MPEG when it is named .mp3.
describe("a filename outranks a MOD signature inside audio", () => {
  async function mp3WithModSignature(): Promise<Uint8Array> {
    const bytes = new Uint8Array(
      await readFile("tests/test-files/mp3/bitrate-mode/cbr-lame.mp3"),
    );
    bytes.fill(0, 952, 1080);
    bytes.set(encoder.encode("M.K."), 1080);
    return bytes;
  }

  for (const backend of BACKENDS) {
    // Slice 1 review: TagLib's MPEG probe claims the stream, so a MOD
    // signature alone is not evidence for a nameless buffer.
    it(`[${backend}] a nameless MPEG stream with "M.K." at offset 1080 stays MP3`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(await mp3WithModSignature());
      try {
        expect(file.getFormat()).toStrictEqual("MP3");
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] an MP3 named .mod stays MP3 and keeps its ID3v2 tag through a save`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open({
        name: "song.mod",
        data: new Uint8Array(
          await readFile("tests/test-files/mp3/kiss-snippet.mp3"),
        ),
      });
      let saved: Uint8Array;
      try {
        expect(file.getFormat()).toStrictEqual("MP3");
        file.tag().setTitle("Hello");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        new TextDecoder("latin1").decode(saved.subarray(0, 3)),
      ).toStrictEqual("ID3");
    });

    it(`[${backend}] a named .mp3 with "M.K." at offset 1080 stays MP3`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open({
        name: "song.mp3",
        data: await mp3WithModSignature(),
      });
      try {
        expect(file.getFormat()).toStrictEqual("MP3");
      } finally {
        file.dispose();
      }
    });
  }
});

// TagLib's four Ogg probes look for "OggS" and the codec's marker anywhere in
// the first KB, a leading ID3v2 tag included (taglib-mfmy.19): an MP3 whose
// tag carried an Ogg file opened as that file, and a save edited it inside
// the tag.
describe("an Ogg file inside an ID3v2 tag does not choose the class", () => {
  const OGG = {
    OGG: "tests/test-files/ogg/kiss-snippet.ogg",
    OPUS: "tests/test-files/opus/kiss-snippet.opus",
    SPEEX: "tests/test-files/speex/kiss-snippet.spx",
    OggFLAC: "tests/test-files/oga/kiss-snippet-flac.oga",
  } as const;
  const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
  const syncsafe = (n: number) =>
    Uint8Array.from([21, 14, 7, 0].map((shift) => (n >> shift) & 0x7f));
  const id3v2 = (id: string, body: Uint8Array) => {
    const frame = cat(
      encoder.encode(id),
      syncsafe(body.length),
      new Uint8Array(2),
      body,
    );
    return cat(
      encoder.encode("ID3"),
      Uint8Array.of(4, 0, 0),
      syncsafe(frame.length),
      frame,
    );
  };
  const geob = (file: Uint8Array) =>
    id3v2("GEOB", cat(encoder.encode("\0audio/ogg\0a.ogg\0\0"), file));

  for (const backend of BACKENDS) {
    it(`[${backend}] an MP3 stays MP3 under any name, and keeps the file it carries`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const mp3 = new Uint8Array(
        await readFile("tests/test-files/mp3/kiss-snippet.mp3"),
      );
      const audio = mp3.subarray(id3End(mp3));
      const results: unknown[] = [];
      const expected: unknown[] = [];
      for (const [codec, path] of Object.entries(OGG)) {
        const carried = new Uint8Array(await readFile(path));
        const data = cat(geob(carried), audio);
        for (const name of [undefined, "a.mp3", "a.ogg", "a.opus"]) {
          const file = await tl.open(
            name === undefined ? data : { name, data },
          );
          try {
            file.setProperty("title", "New");
            file.save();
            const saved = Buffer.from(file.getFileBuffer());
            results.push([
              codec,
              name,
              file.getFormat(),
              saved.includes(Buffer.from(carried)),
              saved
                .subarray(-audio.length - 128)
                .includes(Buffer.from(audio.subarray(0, 4096))),
            ]);
          } finally {
            file.dispose();
          }
          expected.push([codec, name, "MP3", true, true]);
        }
      }
      expect(results).toStrictEqual(expected);
    });

    it(`[${backend}] a second ID3v2 tag carrying one does not choose it either`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const mp3 = new Uint8Array(
        await readFile("tests/test-files/mp3/kiss-snippet.mp3"),
      );
      const ogg = new Uint8Array(await readFile(OGG.OGG));
      const first = (size: number) =>
        id3v2("TIT2", encoder.encode(`\u0003${"T".repeat(size)}`));
      const formats: unknown[] = [];
      for (const size of [10, 3000]) {
        const data = cat(first(size), geob(ogg), mp3.subarray(id3End(mp3)));
        for (const input of [data, { name: "a.mp3", data }]) {
          const file = await tl.open(input);
          formats.push(file.getFormat());
          file.dispose();
        }
      }
      expect(formats).toStrictEqual(["MP3", "MP3", "MP3", "MP3"]);
    });

    it(`[${backend}] an Ogg file whose own tag carries another keeps both intact`, async () => {
      // TagLib's Ogg reader starts at the first page in the file, the carried
      // one, so such a file is edited through its ID3v2 tag.
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const carried = Buffer.from(await readFile(OGG.OGG));
      const own = Buffer.from(await readFile("lib/taglib/tests/data/test.ogg"));
      const data = cat(geob(carried), own);
      for (const input of [data, { name: "a.ogg", data }]) {
        const file = await tl.open(input);
        try {
          file.setProperty("title", "New");
          file.save();
          const saved = Buffer.from(file.getFileBuffer());
          expect([
            saved.includes(carried),
            saved.includes(own),
            file.getProperty("title"),
          ]).toStrictEqual([true, true, ["New"]]);
        } finally {
          file.dispose();
        }
      }
    });

    it(`[${backend}] a real Ogg file opens as itself, after an ID3v2 tag too`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const results: unknown[] = [];
      const expected: unknown[] = [];
      for (const [codec, path] of Object.entries(OGG)) {
        const ogg = new Uint8Array(await readFile(path));
        const small = id3v2("TIT2", encoder.encode("\u0003Tag"));
        const large = id3v2(
          "TIT2",
          encoder.encode(`\u0003${"T".repeat(5000)}`),
        );
        for (const [label, prefix] of [
          ["bare", new Uint8Array(0)],
          ["small tag", small],
          ["5 KB tag", large],
        ] as const) {
          const file = await tl.open(cat(prefix, ogg));
          let saved: Uint8Array;
          let format: string;
          try {
            format = file.getFormat();
            file.setProperty("title", "New");
            file.save();
            saved = file.getFileBuffer();
          } finally {
            file.dispose();
          }
          const reopened = await tl.open(saved);
          results.push([codec, label, format, reopened.getProperty("title")]);
          reopened.dispose();
          expected.push([codec, label, codec, ["New"]]);
        }
      }
      expect(results).toStrictEqual(expected);
    });
  }
});

// A MOD or S3M starts with its title, so a song named "MAC ATTACK" starts with
// Monkey's Audio magic (taglib-mfmy.20): it opened as APE, and a save appended
// an APE tag while the title in the module never changed.
describe("a tracker title that spells another format's magic", () => {
  /** Write `title` as Latin-1 over the 20 title bytes. */
  const withTitle = (source: Uint8Array, title: string) => {
    const out = source.slice();
    out.fill(0, 0, 20);
    out.set(Buffer.from(title, "latin1").subarray(0, 20), 0);
    return out;
  };

  const TITLES = [
    "MAC ATTACK",
    "RIFF....WAVE",
    "RF64....WAVE",
    "FORM....AIFF",
    "wvpk",
    "MP+ song",
    "MPCK",
    "TTA1",
    "fLaC",
    "OggS OpusHead",
    // Trackers leave old bytes after the first NUL, and titles are not all
    // ASCII. "MP+7" reads as a Musepack version, with hours of audio.
    "MAC ATTACK\0old",
    "MAC \u00e4\u00f6\u00fc",
    "RIFF....WAVE\0\u0007x",
    "wvpk\0old",
    "MP+7",
    "MP+7\0old",
    "MP+G",
    // Read as a chunk or a version that a real file would not have.
    "RIFF....WAVE5fun",
    "MAC 2.9g",
  ];
  const SOURCES = {
    MOD: ["lib/taglib/tests/data/test.mod", "a.mod"],
    S3M: ["lib/taglib/tests/data/test.s3m", "a.s3m"],
  } as const;

  for (const backend of BACKENDS) {
    for (const [format, [path, name]] of Object.entries(SOURCES)) {
      it(`[${backend}] ${format}: opens as ${format} and keeps the edited title`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const source = new Uint8Array(await readFile(path));
        const results: unknown[] = [];
        for (const title of TITLES) {
          for (const named of [false, true]) {
            const data = withTitle(source, title);
            const open = (bytes: Uint8Array) =>
              tl.open(named ? { name, data: bytes } : bytes);
            const file = await open(data);
            let saved: Uint8Array;
            let opened: string;
            try {
              opened = file.getFormat();
              file.setProperty("title", "New");
              file.save();
              saved = file.getFileBuffer();
            } finally {
              file.dispose();
            }
            const reopened = await open(saved);
            results.push([
              title,
              named,
              opened,
              reopened.getProperty("title"),
              Buffer.compare(saved.subarray(28), data.subarray(28)),
            ]);
            reopened.dispose();
          }
        }
        expect(results).toStrictEqual(
          TITLES.flatMap((title) =>
            [false, true].map((named) => [title, named, format, ["New"], 0]),
          ),
        );
      });
    }

    it(`[${backend}] a MOD titled "Extended Module: x" is not an XM, and a stripped XM is`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = new Uint8Array(await readFile(SOURCES.MOD[0]));
      const signed = withTitle(source, "Extended Module: x");
      const unsigned = signed.slice().fill(0, 1080, 1084);
      const stripped = new Uint8Array(
        await readFile("lib/taglib/tests/data/stripped.xm"),
      );
      const formats: string[] = [];
      for (const input of [
        signed,
        { name: "a.mod", data: signed },
        { name: "a.mod", data: unsigned },
        stripped,
        { name: "a.mod", data: stripped },
      ]) {
        const file = await tl.open(input);
        formats.push(file.getFormat());
        file.dispose();
      }
      expect(formats).toStrictEqual(["MOD", "MOD", "MOD", "XM", "XM"]);
    });

    // A stripped XM starts with zeros too, and has numbers where a MOD has a sample name.
    it(`[${backend}] a MOD without a title whose sample name has control characters is no XM`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = new Uint8Array(await readFile(SOURCES.MOD[0]));
      using file = await tl.open({ name: "a.mod", data: source });
      const comment = ["one\r\ntwo two two\r\nthree"];
      file.setProperties({ title: [], comment });
      file.save();
      const saved = file.getFileBuffer();
      const formats: string[] = [];
      for (const input of [saved, { name: "a.mod", data: saved }]) {
        using reopened = await tl.open(input);
        formats.push(reopened.getFormat());
      }
      expect(formats).toStrictEqual(["MOD", "MOD"]);
    });

    it(`[${backend}] a FLAC of unknown length keeps its class when its name says so`, async () => {
      // Streaming encoders write 0 total samples, which reads as no duration.
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const data = new Uint8Array(
        await readFile("tests/test-files/flac/kiss-snippet.flac"),
      );
      data[21] &= 0xf0;
      data.fill(0, 22, 26);
      data.set(encoder.encode("M.K."), 1080);
      data.fill(0, 952, 1080);
      const file = await tl.open({ name: "a.flac", data });
      expect(file.getFormat()).toStrictEqual("FLAC");
      file.dispose();
    });

    it(`[${backend}] audio behind bytes of plain text still opens`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const formats: unknown[] = [];
      const files = {
        FLAC: "tests/test-files/flac/kiss-snippet.flac",
        OGG: "tests/test-files/ogg/kiss-snippet.ogg",
        OPUS: "tests/test-files/opus/kiss-snippet.opus",
        APE: "lib/taglib/tests/data/mac-399.ape",
      };
      for (const [format, path] of Object.entries(files)) {
        const audio = new Uint8Array(await readFile(path));
        const data = new Uint8Array(100 + audio.length).fill(0x41);
        data.set(audio, 100);
        const file = await tl.open(data);
        formats.push([format, file.getFormat()]);
        file.dispose();
      }
      expect(formats).toStrictEqual(
        Object.keys(files).map((format) => [format, format]),
      );
    });

    it(`[${backend}] an unsigned 15-sample MOD named .mod opens as MOD under such a title`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = new Uint8Array(await readFile(SOURCES.MOD[0]));
      source.fill(0, 1080, 1084);
      const formats: unknown[] = [];
      for (const title of TITLES) {
        const file = await tl.open({
          name: "a.mod",
          data: withTitle(source, title),
        });
        formats.push([title, file.getFormat()]);
        file.dispose();
      }
      expect(formats).toStrictEqual(TITLES.map((title) => [title, "MOD"]));
    });

    it(`[${backend}] a WAV whose sizes happen to be text stays WAV`, async () => {
      // "RIFF" ABCD "WAVE" "JUNK" 92: twenty bytes that read as a title.
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const wav = zeroWav();
      const junk = new Uint8Array(8 + 92);
      junk.set(encoder.encode("JUNK"), 0);
      junk[4] = 92;
      const data = new Uint8Array(wav.length + junk.length);
      data.set(wav.subarray(0, 12), 0);
      data.set(encoder.encode("ABCD"), 4);
      data.set(junk, 12);
      data.set(wav.subarray(12), 12 + junk.length);
      for (const input of [data, { name: "a.wav", data }]) {
        const file = await tl.open(input);
        expect(file.getFormat()).toStrictEqual("WAV");
        file.dispose();
      }
    });
  }
});

// A file whose start proves a format is never opened as another, whatever its
// name or what stands further in (taglib-mfmy.151, taglib-mfmy.21).
describe("a file whose start proves a format opens as that format or not at all", () => {
  const FILES = "tests/test-files";
  const DATA = "lib/taglib/tests/data";
  const NAMES = [
    "a.mod",
    "a.s3m",
    "a.it",
    "a.mpc",
    "a.mp3",
    "a.flac",
    "a.ape",
    "a.ogg",
    "a.mka",
    "a",
  ];
  const read = async (path: string) => new Uint8Array(await readFile(path));

  /** `source` with a MOD signature and an order table that fits. */
  const withModSignature = (source: Uint8Array) => {
    const out = source.slice();
    out.fill(0, 952, 1080);
    out.set(encoder.encode("M.K."), 1080);
    return out;
  };

  /** What `data` opens as from bytes and by path, under each name. */
  async function formats(tl: TagLib, data: Uint8Array): Promise<string[]> {
    const found = new Set<string>();
    await withTempDir(async (dir) => {
      for (const name of NAMES) {
        const path = join(dir, name);
        await writeFile(path, data);
        for (const input of [
          data.slice(),
          { name, data: data.slice() },
          path,
        ]) {
          try {
            using file = await tl.open(input);
            found.add(file.getFormat());
          } catch (error) {
            found.add((error as { code?: string }).code ?? String(error));
          }
        }
      }
    });
    return [...found];
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] a cut-off file is not opened by a marker further in, or by its name`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const flac = await read(`${FILES}/flac/kiss-snippet.flac`);
      // A container cut off early in its FLAC audio, whose header it repeats.
      const withFlac = async (path: string) =>
        new Uint8Array(
          Buffer.concat([(await read(path)).subarray(0, 300), flac]),
        );
      const cut = {
        matroska: (await read(`${DATA}/no-tags.mka`)).subarray(0, -1),
        matroskaFlac: await withFlac(`${FILES}/matroska/kiss-snippet.mka`),
        mp4Flac: await withFlac(`${FILES}/mp4/flac.m4a`),
        asfFlac: await withFlac(`${DATA}/real_example.wma`),
        webm: (await read(`${FILES}/matroska/kiss-snippet.webm`)).subarray(
          0,
          -1,
        ),
        mp4: (await read(`${FILES}/mp4/flac.m4a`)).subarray(0, -1),
        asf: (await read(`${DATA}/real_example.wma`)).subarray(0, 2000),
        dsf: (await read(`${DATA}/empty10ms.dsf`)).subarray(0, -1),
        dsdiff: (await read(`${DATA}/empty10ms.dff`)).subarray(0, -1),
      };
      const results: unknown[] = [];
      for (const [name, data] of Object.entries(cut)) {
        results.push([name, await formats(tl, data)]);
      }
      expect(results).toStrictEqual(
        Object.keys(cut).map((name) => [name, ["INVALID_FORMAT"]]),
      );
    });

    it(`[${backend}] audio with a module's signature in it keeps its format under any name`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const s3mInFlac = await read(`${FILES}/flac/kiss-snippet.flac`);
      s3mInFlac.set(encoder.encode("SCRM"), 44);
      const tagged = await read(`${DATA}/xing.mp3`);
      const audio = {
        MP3: withModSignature(
          await read(`${FILES}/mp3/bitrate-mode/cbr-lame.mp3`),
        ),
        "MP3 ": withModSignature(tagged),
        FLAC: withModSignature(await read(`${FILES}/flac/kiss-snippet.flac`)),
        "FLAC ": s3mInFlac,
        "FLAC  ": await read(`${DATA}/empty-seektable.flac`),
        MP4: await read(`${FILES}/mp4/fragmented.m4a`),
        WV: await read(`${DATA}/infloop.wv`),
      };
      const results: unknown[] = [];
      for (const [name, data] of Object.entries(audio)) {
        results.push([name, await formats(tl, data)]);
      }
      expect(results).toStrictEqual(
        Object.keys(audio).map((name) => [name, [name.trim()]]),
      );
    });

    it(`[${backend}] an MP3 with "M.K." at 1080, named .mod, keeps its audio through a save`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = withModSignature(
        await read(`${FILES}/mp3/bitrate-mode/cbr-lame.mp3`),
      );
      using file = await tl.open({ name: "a.mod", data: source });
      file.tag().setTitle("New");
      file.save();
      const saved = file.getFileBuffer();
      const start = id3End(saved);
      expect([
        start > 0,
        Buffer.compare(saved.subarray(start, start + source.length), source),
      ]).toStrictEqual([true, 0]);
    });

    it(`[${backend}] an ID3v2 tag without audio is not a module`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const data = await read(`${DATA}/compressed_id3_frame.mp3`);
      using file = await tl.open({ name: "a.mod", data });
      expect(file.getFormat()).toStrictEqual("MP3");
    });
  }
});
