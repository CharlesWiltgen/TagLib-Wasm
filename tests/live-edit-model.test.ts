/**
 * Live edit-model reconstruction: a partial save replays the recorded
 * mutating calls the caller WROTE, never the read projection; full save-as
 * saves the live object directly. Replaying the projection rewrote fields
 * nobody edited (a title edit overwrote APEv2's and ID3v1's artist) and
 * dropped write intent the read cannot represent (a FLAC strip, an MP4
 * `"both"` chapter style, and a same-file destination's identity).
 */

import { isTagLibError } from "../src/errors.ts";
import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  applyTags,
  clearTags,
  readTags,
  setBufferMode,
} from "../src/simple/index.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { type TagLibError } from "../src/errors.ts";
import { cpuTime, expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH, FORMATS } from "./shared-fixtures.ts";
import { patchFlacComments } from "./test-utils.ts";
import { encodeMessagePack } from "../src/msgpack/encoder.ts";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { WasmArena } from "../src/runtime/wasi-memory.ts";
import { parseYear } from "../src/utils/mirror-fields.ts";
import { mergeTagUpdates, readExtendedTag } from "../src/utils/tag-mapping.ts";
import { toNativePropertyPatch } from "../src/taglib/property-merge.ts";
import type { SaveOptions } from "../src/types.ts";
import type { TagLibModule } from "../src/wasm.ts";

const enc = new TextEncoder();
const decLatin1 = new TextDecoder("latin1");
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
type Via = "path-mode save-as" | "partial save-as";
const VIAS: readonly Via[] = ["path-mode save-as", "partial save-as"];

// --- byte helpers -----------------------------------------------------------

function cat(...parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((total, part) => total + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function synchsafe(value: number): Uint8Array {
  return new Uint8Array([
    (value >> 21) & 0x7f,
    (value >> 14) & 0x7f,
    (value >> 7) & 0x7f,
    value & 0x7f,
  ]);
}

function frame(id: string, body: Uint8Array): Uint8Array {
  return cat(enc.encode(id), synchsafe(body.length), new Uint8Array(2), body);
}

function textFrame(id: string, value: string): Uint8Array {
  return frame(id, cat(new Uint8Array([3]), enc.encode(value)));
}

function id3v2Tag(frames: Uint8Array[]): Uint8Array {
  const body = cat(...frames);
  return cat(
    enc.encode("ID3"),
    new Uint8Array([4, 0, 0]),
    synchsafe(body.length),
    body,
  );
}

function apeText(key: string, value: string): Uint8Array {
  const encoded = enc.encode(value);
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, encoded.length, true);
  return cat(head, enc.encode(key), new Uint8Array([0]), encoded);
}

function apev2Tag(items: Uint8Array[]): Uint8Array {
  const body = cat(...items);
  const footer = new Uint8Array(32);
  footer.set(enc.encode("APETAGEX"), 0);
  const view = new DataView(footer.buffer);
  view.setUint32(8, 2000, true);
  view.setUint32(12, body.length + 32, true);
  view.setUint32(16, items.length, true);
  return cat(body, footer);
}

interface Id3v1Fields {
  title?: string;
  artist?: string;
  album?: string;
  year?: string;
  comment?: string;
  track?: number;
  genre?: number;
}

function id3v1Tag(fields: Id3v1Fields): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(enc.encode("TAG"), 0);
  const put = (offset: number, width: number, value: string | undefined) => {
    if (value !== undefined)
      tag.set(enc.encode(value).subarray(0, width), offset);
  };
  put(3, 30, fields.title);
  put(33, 30, fields.artist);
  put(63, 30, fields.album);
  put(93, 4, fields.year);
  put(97, 28, fields.comment);
  tag[126] = fields.track ?? 0;
  tag[127] = fields.genre ?? 255;
  return tag;
}

function containsBytes(hay: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function id3v1AtEnd(bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length < 128) return undefined;
  const tag = bytes.subarray(bytes.length - 128);
  return decLatin1.decode(tag.subarray(0, 3)) === "TAG" ? tag : undefined;
}

function id3v1Field(
  block: Uint8Array | undefined,
  offset: number,
  width: number,
): string {
  if (block === undefined) return "";
  const raw = block.subarray(offset, offset + width);
  const nul = raw.indexOf(0);
  return decLatin1.decode(nul === -1 ? raw : raw.subarray(0, nul));
}

/** Everything between the leading ID3v2 tag and a trailing ID3v1 block. */
function audioOnly(bytes: Uint8Array): Uint8Array {
  let start = 0;
  if (decLatin1.decode(bytes.subarray(0, 3)) === "ID3") {
    const size =
      (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
    start = 10 + size;
  }
  const end =
    id3v1AtEnd(bytes) === undefined ? bytes.length : bytes.length - 128;
  return bytes.subarray(start, end);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

// --- fixtures ---------------------------------------------------------------

interface Mp3Seed {
  readonly id3v2?: Uint8Array[];
  readonly ape?: Uint8Array[];
  readonly id3v1?: Id3v1Fields;
}

/** The MP3 fixture's audio alone, reseeded with the given tags. */
async function mp3With(seed: Mp3Seed): Promise<Uint8Array> {
  const plain = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const tagSize =
    (plain[6] << 21) | (plain[7] << 14) | (plain[8] << 7) | plain[9];
  let audio = plain.subarray(10 + tagSize);
  if (
    decLatin1.decode(audio.subarray(audio.length - 128, audio.length - 125)) ===
    "TAG"
  ) {
    audio = audio.subarray(0, audio.length - 128);
  }
  return cat(
    seed.id3v2 === undefined ? new Uint8Array(0) : id3v2Tag(seed.id3v2),
    audio,
    seed.ape === undefined ? new Uint8Array(0) : apev2Tag(seed.ape),
    seed.id3v1 === undefined ? new Uint8Array(0) : id3v1Tag(seed.id3v1),
  );
}

async function flacWithPrependedId3(frames: Uint8Array[]): Promise<Uint8Array> {
  const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
  return cat(id3v2Tag(frames), flac);
}

/**
 * Open one backend's isolation copy. Both vias save-as to a destination path:
 * the path-mode via proves the detach path; the partial via opens a File (so
 * WASI does not take the path-mode shortcut) and saves to the original path,
 * which is still a save-as because the handle's source is the File, not that
 * path.
 *
 * Every partial via asserts the handle really is partial before returning, so
 * a fixture or window change cannot silently turn these into full-load tests.
 */
async function openVia(
  backend: Backend,
  via: Via,
  sourcePath: string,
  footerSize: number,
  headerSize = 4096,
) {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  if (via === "path-mode save-as") return taglib.open(sourcePath);
  const bytes = new Uint8Array(await readFile(sourcePath));
  const file = await taglib.open(new File([bytes], sourcePath), {
    partial: true,
    maxHeaderSize: headerSize,
    maxFooterSize: footerSize,
  });
  expectThrows(
    () => file.getFileBuffer(),
    "INVALID_ARGUMENT",
    "the start and the end",
  );
  return file;
}

// --- reproduction tests -----------------------------------------------------

for (const via of VIAS) {
  it(`${via}: an MPEG rebuild keeps APEv2's and ID3v1's artists beside an edited title on both backends`, async () => {
    const seed = await mp3With({
      id3v2: [textFrame("TIT2", "V2Title"), textFrame("TPE1", "V2Artist")],
      ape: [apeText("TITLE", "ApeTitle"), apeText("ARTIST", "ApeArtist")],
      id3v1: {
        title: "V1Title",
        artist: "V1Artist",
        album: "V1Album",
        comment: "V1Comment",
        genre: 17,
      },
    });
    const dir = await mkdtemp(join(tmpdir(), "taglib-edit-model-"));
    try {
      for (const backend of BACKENDS) {
        const work = join(dir, `${backend}.mp3`);
        await writeFile(work, seed);
        const file = await openVia(backend, via, work, 1024);
        const out = join(dir, `${backend}-out.mp3`);
        const target = via === "partial save-as" ? work : out;
        try {
          file.tag().setTitle("NewTitle");
          await file.saveToFile(target);
        } finally {
          file.dispose();
        }
        const saved = new Uint8Array(await readFile(target));
        expect(
          containsBytes(saved, apeText("ARTIST", "ApeArtist")),
          `${backend}: APEv2 ARTIST is untouched`,
        ).toBe(true);
        expect(
          id3v1Field(id3v1AtEnd(saved), 33, 30),
          `${backend}: ID3v1 artist`,
        ).toStrictEqual("V1Artist");
        expect(
          id3v1Field(id3v1AtEnd(saved), 63, 30),
          `${backend}: ID3v1 album`,
        ).toStrictEqual("V1Album");
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
}

// The same defect on a DIRECT non-basic property write: re-sending the union
// projection to the replace-style map write rewrote the secondary tags' basic
// fields. Both backends now apply the named keys as a delta to their physical
// owners, so an unrelated COMPOSER write must leave both artists alone.
it("a non-basic property write leaves APEv2's and ID3v1's artists intact on both backends", async () => {
  const seed = await mp3With({
    id3v2: [textFrame("TIT2", "V2Title"), textFrame("TPE1", "V2Artist")],
    ape: [apeText("TITLE", "ApeTitle"), apeText("ARTIST", "ApeArtist")],
    id3v1: {
      title: "V1Title",
      artist: "V1Artist",
      album: "V1Album",
      genre: 17,
    },
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.setProperties({ COMPOSER: ["Comp"] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      containsBytes(saved, apeText("ARTIST", "ApeArtist")),
      `${backend}: APEv2 ARTIST is untouched`,
    ).toBe(true);
    expect(
      id3v1Field(id3v1AtEnd(saved), 33, 30),
      `${backend}: ID3v1 artist`,
    ).toStrictEqual("V1Artist");
    const reopened = await taglib.open(saved);
    try {
      expect(
        reopened.getProperty("COMPOSER"),
        `${backend}: COMPOSER`,
      ).toStrictEqual(["Comp"]);
    } finally {
      reopened.dispose();
    }
  }
});

// An unrelated property write must not rewrite other frames: two bare COMM
// frames in different languages both project to COMMENT, so a whole-map
// setProperties replace would drop frames that disagree with the merged list.
it("a property write leaves multilingual COMM frames intact on both backends", async () => {
  const comm = (lang: string, text: string) =>
    frame(
      "COMM",
      cat(
        new Uint8Array([3]),
        enc.encode(lang),
        new Uint8Array([0]),
        enc.encode(text),
      ),
    );
  const seed = await mp3With({
    id3v2: [
      textFrame("TIT2", "V2Title"),
      comm("eng", "Hello"),
      comm("fra", "Bonjour"),
    ],
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed.slice());
    let saved: Uint8Array;
    try {
      file.setProperties({ COMPOSER: ["Only V2"] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      containsBytes(saved, enc.encode("Hello")),
      `${backend}: eng comment survives`,
    ).toBe(true);
    expect(
      containsBytes(saved, enc.encode("Bonjour")),
      `${backend}: fra comment survives`,
    ).toBe(true);
    const reopened = await taglib.open(saved);
    try {
      expect(
        reopened.getId3v2Frames("COMM"),
        `${backend}: both COMM frames survive`,
      ).toHaveLength(2);
      expect(
        reopened.getProperty("COMPOSER"),
        `${backend}: COMPOSER`,
      ).toStrictEqual(["Only V2"]);
    } finally {
      reopened.dispose();
    }
  }
});

// A tag() read joins a field's values (" / "), so writing the read back must
// change nothing, or it merges every copy into one (taglib-mfmy.7).
it("echoing tag() text leaves multilingual COMM frames and a TXXX twin intact on both backends", async () => {
  const lang = (id: string, code: string, text: string) =>
    frame(
      id,
      cat(
        new Uint8Array([3]),
        enc.encode(code),
        new Uint8Array([0]),
        enc.encode(text),
      ),
    );
  const txxx = (description: string, text: string) =>
    frame(
      "TXXX",
      cat(
        new Uint8Array([3]),
        enc.encode(description),
        new Uint8Array([0]),
        enc.encode(text),
      ),
    );
  const seed = await mp3With({
    id3v2: [
      textFrame("TIT2", "Kiss"),
      txxx("TITLE", "TwinTitle"),
      lang("COMM", "eng", "Hello"),
      lang("COMM", "fra", "Bonjour"),
    ],
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed.slice());
    let saved: Uint8Array;
    try {
      const tag = file.tag();
      expect(
        { title: tag.title, comment: tag.comment },
        `${backend}: the joined reads`,
      ).toStrictEqual({
        title: "Kiss / TwinTitle",
        comment: "Hello / Bonjour",
      });
      tag.setTitle(tag.title).setComment(tag.comment);
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(saved);
    try {
      expect(
        {
          TIT2: frameTexts(reopened, "TIT2").slice(1),
          TXXX: frameTexts(reopened, "TXXX").slice(1),
          COMM: reopened.getId3v2Frames("COMM").length,
          title: reopened.properties().title,
          comment: reopened.properties().comment,
        },
        `${backend}: the echo rewrote a field`,
      ).toStrictEqual({
        TIT2: "Kiss",
        TXXX: "TITLE\0TwinTitle",
        COMM: 2,
        title: ["Kiss", "TwinTitle"],
        comment: ["Hello", "Bonjour"],
      });
    } finally {
      reopened.dispose();
    }
  }
});

/** The concatenated text bodies of every frame `id` on a reopened file. */
function frameTexts(
  file: { getId3v2Frames(id: string): { data: Uint8Array }[] },
  id: string,
): string {
  return file
    .getId3v2Frames(id)
    .map((entry) => decLatin1.decode(entry.data))
    .join("\n");
}

/** A USLT body: UTF-8 encoding, language, empty description, text. */
function lyricsFrame(text: string): Uint8Array {
  return frame(
    "USLT",
    cat(
      new Uint8Array([3]),
      enc.encode("eng"),
      new Uint8Array([0]),
      enc.encode(text),
    ),
  );
}

// A tag outside TagLib's fan-out that holds a separate total and no number
// (a FLAC file's ID3v2 with only TXXX:TRACKTOTAL) keeps that spelling and
// takes the new total: every representation is updated, none is deleted.
it("a FLAC's ID3v2 holding only TXXX:TRACKTOTAL takes a new total on both backends", async () => {
  const txxx = frame(
    "TXXX",
    cat(
      new Uint8Array([3]),
      enc.encode("TRACKTOTAL"),
      new Uint8Array([0]),
      enc.encode("12"),
    ),
  );
  const seed = await flacWithPrependedId3([txxx]);
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed.slice());
    let saved: Uint8Array;
    try {
      file.setProperties({ totalTracks: ["15"] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(saved);
    try {
      expect(
        {
          TXXX: frameTexts(reopened, "TXXX").slice(1),
          TRCK: reopened.getId3v2Frames("TRCK").length,
          totalTracks: reopened.properties().totalTracks,
        },
        `${backend}: the ID3v2 copy of the total`,
      ).toStrictEqual({
        TXXX: "TRACKTOTAL\u000015",
        TRCK: 0,
        totalTracks: ["15"],
      });
    } finally {
      reopened.dispose();
    }
  }
});

// Both bindings take a property patch as the same MessagePack bytes and
// decode it with the same C++ (src/capi/taglib_property_patch_decode.h): a
// patch is exactly {edits}, and anything else is rejected whole.
describe("native property patch decoding agrees on both bindings", () => {
  const good = toNativePropertyPatch({ TITLE: ["T"] });
  const shapes: Array<[string, unknown, boolean]> = [
    ["a well-formed patch", good, true],
    ["a flat map", { TITLE: ["T"] }, false],
    ["no edits", {}, false],
    ["an unknown field", { ...good, extra: {} }, false],
    ["a non-list value", { ...good, edits: { TITLE: "T" } }, false],
    [
      "a non-string mp4Atom",
      { ...good, edits: { TITLE: { values: ["T"], mp4Atom: 5 } } },
      false,
    ],
    [
      "an unknown field in a value",
      { ...good, edits: { TITLE: { values: ["T"], extra: 1 } } },
      false,
    ],
    // MessagePack drops an undefined entry, so it is absent on both.
    [
      "an undefined edit beside a real one",
      { ...good, edits: { TITLE: undefined, ARTIST: ["A"] } },
      true,
    ],
    ["an undefined top-level field", { ...good, extra: undefined }, true],
    ["a strict patch", { ...good, strict: true }, true],
    ["a strict that is no boolean", { ...good, strict: "yes" }, false],
    [
      "a malformed value under an empty key",
      { ...good, edits: { "": 5, TITLE: ["T"] } },
      false,
    ],
    [
      "a value with an embedded NUL",
      { ...good, edits: { TITLE: ["a\u0000b"] } },
      false,
    ],
    ["edits as bytes", { ...good, edits: new Uint8Array(0) }, false],
  ];
  /** A patch whose one key is not UTF-8 (FF FF FF FF on the wire). */
  const nonUtf8Key = (() => {
    const bytes = encodeMessagePack(
      toNativePropertyPatch({ "\u0001\u0002\u0003\u0004": ["Bad"] }),
    );
    const at = bytes.findIndex(
      (b, i) => b === 1 && bytes[i + 1] === 2 && bytes[i + 2] === 3,
    );
    bytes.fill(0xff, at, at + 4);
    return bytes;
  })();
  // Raw bytes, sent as they are (no encoding).
  shapes.push(
    ["empty bytes", new Uint8Array(0), false],
    ["a key that is not UTF-8", nonUtf8Key, false],
  );
  const expected = shapes.map(([label, , accepted]) => [label, accepted]);
  /** The bytes a shape sends: raw bytes as they are, anything else encoded. */
  const wire = (patch: unknown): Uint8Array =>
    patch instanceof Uint8Array && !("edits" in patch)
      ? patch
      : encodeMessagePack(patch);

  it("[wasi] rejects every malformed shape", async () => {
    using wasi = await loadWasiHost({ wasmPath: "build/taglib-wasi.wasm" });
    const seed = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const results = shapes.map(([label, patch]) => {
      using arena = new WasmArena(wasi);
      const input = arena.allocBuffer(seed);
      const handle = wasi.tl_live_open_buffer(input.ptr, input.size, 0);
      expect(handle, `${label}: open`).not.toBe(0);
      try {
        const bytes = arena.allocBuffer(wire(patch));
        return [
          label,
          wasi.tl_live_set_properties(
            handle,
            bytes.ptr,
            bytes.size,
            arena.allocUint32().ptr,
          ) !== 0,
        ];
      } finally {
        wasi.tl_live_dispose(handle);
      }
    });
    expect(results).toStrictEqual(expected);
  });

  /** The binding throws an error with the native code where the WASI one returns null. */
  function accepts(write: () => unknown): boolean {
    try {
      write();
      return true;
    } catch (error) {
      if ((error as { nativeCode?: unknown }).nativeCode === undefined)
        throw error;
      return false;
    }
  }

  it("[emscripten] rejects every malformed shape", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const module = (taglib as unknown as { module: TagLibModule }).module;
    const seed = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const results = shapes.map(([label, patch]) => {
      const raw = module.createFileHandle() as unknown as {
        loadFromBuffer(buffer: Uint8Array): boolean;
        setProperties(patch: Uint8Array): Uint8Array;
        destroy(): void;
      };
      try {
        expect(raw.loadFromBuffer(seed), `${label}: open`).toBe(true);
        return [label, accepts(() => raw.setProperties(wire(patch)))];
      } finally {
        raw.destroy();
      }
    });
    expect(results).toStrictEqual(expected);
  });
});

// An invalidated handle refuses a property write the same way on both
// bindings, and says why: it is not a malformed patch.
it("a property write on an invalidated handle reports the handle on both backends", async () => {
  const seed = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const messages: Record<string, string> = {};
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed.slice());
    try {
      // The handle is protected on AudioFile; invalidate it as a failed save
      // would.
      (
        file as unknown as { handle: { invalidate(): void } }
      ).handle.invalidate();
      try {
        file.setProperty("TITLE", "After");
        messages[backend] = "no error";
      } catch (error) {
        messages[backend] = (error as TagLibError).code;
      }
    } finally {
      file.dispose();
    }
  }
  expect(messages).toStrictEqual({
    wasi: "HANDLE_INVALIDATED",
    emscripten: "HANDLE_INVALIDATED",
  });
});

// A tag outside TagLib's fan-out holding only a separate total (an MP3's
// APEv2 with TRACKTOTAL and no TRACK) takes a new pair's total.
it("an MP3's APEv2 holding only TRACKTOTAL takes a new pair's total on both backends", async () => {
  const seed = await mp3With({
    id3v2: [textFrame("TRCK", "3")],
    ape: [apeText("TRACKTOTAL", "12")],
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed.slice());
    let saved: Uint8Array;
    try {
      file.tag().setTrack(5, 15);
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(saved);
    try {
      expect(
        {
          TRCK: frameTexts(reopened, "TRCK").slice(1),
          totalTracks: reopened.properties().totalTracks,
        },
        `${backend}: the APEv2 total`,
      ).toStrictEqual({ TRCK: "5/15", totalTracks: ["15"] });
    } finally {
      reopened.dispose();
    }
  }
});

// A zero total states none: "5/0" with a total clear leaves no total in any
// tag, including a holder that keeps a separate one.
it('a "5/0" pair with a total clear leaves an APEv2 holder no total on both backends', async () => {
  const seed = await mp3With({
    id3v2: [textFrame("TRCK", "3")],
    ape: [apeText("TRACKTOTAL", "12")],
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed.slice());
    let saved: Uint8Array;
    try {
      file.setProperties({ trackNumber: ["5/0"], totalTracks: [] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(saved);
    try {
      expect(
        reopened.properties().totalTracks,
        `${backend}: a "0" total was written`,
      ).toBeUndefined();
    } finally {
      reopened.dispose();
    }
  }
});

// FrameFactory names a new frame after its key: a LYRICS write makes a USLT
// described "LYRICS", a COMMENT:ITUNNORM write a COMM described "ITUNNORM".
// The frame an edit replaces keeps its language and its description.
it("editing a lyrics or described comment frame keeps its language and description on both backends", async () => {
  const described = (id: string, code: string, desc: string, text: string) =>
    frame(
      id,
      cat(
        new Uint8Array([3]),
        enc.encode(code),
        enc.encode(desc),
        new Uint8Array([0]),
        enc.encode(text),
      ),
    );
  const seed = await mp3With({
    id3v2: [
      textFrame("TIT2", "Song"),
      described("USLT", "jpn", "", "Old words"),
      described("COMM", "eng", "iTunNORM", " 00000001"),
    ],
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed.slice());
    let saved: Uint8Array;
    try {
      file.setProperties({
        LYRICS: ["New words"],
        "COMMENT:ITUNNORM": [" 00000002"],
      });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(saved);
    try {
      // Frame bodies: encoding byte, language, description, NUL, text.
      const uslt = frameTexts(reopened, "USLT");
      const comm = frameTexts(reopened, "COMM");
      expect(
        {
          usltLanguage: uslt.slice(1, 4),
          usltUndescribed: uslt.slice(4).startsWith("\0"),
          lyrics: reopened.getLyrics().map(({ text }) => text),
          commLanguage: comm.slice(1, 4),
          commDescribed: comm.includes("iTunNORM\0 00000002"),
        },
        `${backend}: the replaced frame's identity`,
      ).toStrictEqual({
        usltLanguage: "jpn",
        usltUndescribed: true,
        lyrics: ["New words"],
        commLanguage: "eng",
        commDescribed: true,
      });
    } finally {
      reopened.dispose();
    }
  }
});

// Read precedence is not write ownership. A tagless MP3 has an empty ID3v2
// tag object, so the typed title materializes ID3v2; the COMPOSER write must
// land in that same tag instead of replacing it from a projection captured
// before the title was written.
it("a tagless MP3 keeps the title written beside a non-basic property on both backends", async () => {
  const seed = await mp3With({});
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.setProperties({ TITLE: ["New"], COMPOSER: ["Comp"] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(saved);
    try {
      expect(
        reopened.tag().title,
        `${backend}: the title the same write created`,
      ).toStrictEqual("New");
      expect(
        reopened.getProperty("COMPOSER"),
        `${backend}: the non-basic key`,
      ).toStrictEqual(["Comp"]);
    } finally {
      reopened.dispose();
    }
  }
});

// ID3v1 cannot represent COMPOSER. The write must reach a tag that can hold
// it instead of being swallowed by the projection's current owner, and the
// ID3v1 fields it never named must stay byte-identical.
it("an ID3v1-only MP3 routes a COMPOSER write to a tag that can hold it", async () => {
  const seed = await mp3With({
    id3v1: {
      title: "V1Title",
      artist: "V1Artist",
      album: "V1Album",
      genre: 17,
    },
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.setProperties({ COMPOSER: ["Comp"] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const v1 = id3v1AtEnd(saved);
    expect(
      id3v1Field(v1, 3, 30),
      `${backend}: ID3v1 title is untouched`,
    ).toStrictEqual("V1Title");
    expect(
      id3v1Field(v1, 33, 30),
      `${backend}: ID3v1 artist is untouched`,
    ).toStrictEqual("V1Artist");
    const reopened = await taglib.open(saved);
    try {
      expect(
        reopened.getProperty("COMPOSER"),
        `${backend}: COMPOSER reached a capable tag`,
      ).toStrictEqual(["Comp"]);
      expect(
        frameTexts(reopened, "TCOM"),
        `${backend}: COMPOSER landed in ID3v2`,
      ).toContain("Comp");
    } finally {
      reopened.dispose();
    }
  }
});

// The projection is APEv2 (the only populated tag, and APEv2 outranks the
// empty ID3v2 object). A combined title+composer write must create ID3v2 for
// both keys and leave APEv2's own album where it was. The write does not copy
// APEv2's album into ID3v2, so the read falls back to APEv2 itself.
it("an APEv2-only MP3 keeps its album when ID3v2 is created by the same write", async () => {
  const seed = await mp3With({ ape: [apeText("ALBUM", "ApeAlbum")] });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.setProperties({ TITLE: ["New"], COMPOSER: ["Comp"] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      containsBytes(saved, apeText("ALBUM", "ApeAlbum")),
      `${backend}: APEv2's album is untouched`,
    ).toBe(true);
    const reopened = await taglib.open(saved);
    try {
      expect(reopened.tag().title, `${backend}: title`).toStrictEqual("New");
      expect(
        reopened.getProperty("ALBUM"),
        `${backend}: the APEv2 album reads through the union fallback`,
      ).toStrictEqual(["ApeAlbum"]);
      expect(
        frameTexts(reopened, "TCOM"),
        `${backend}: COMPOSER landed in ID3v2`,
      ).toContain("Comp");
    } finally {
      reopened.dispose();
    }
  }
});

// A removal deletes a frame whose own projection is an empty list (a TPE1
// with no text): "the frame already holds the value" must not keep it.
it("removing a field deletes its empty-text frame on both backends", async () => {
  const seed = await mp3With({
    id3v2: [frame("TPE1", new Uint8Array([3, 0])), textFrame("TIT2", "Song")],
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    try {
      file.setProperties({ ARTIST: [] });
      expect(
        {
          tpe1: file.getId3v2Frames("TPE1").length,
          tit2: file.getId3v2Frames("TIT2").length,
        },
        `${backend}: only TPE1 removed`,
      ).toStrictEqual({ tpe1: 0, tit2: 1 });
    } finally {
      file.dispose();
    }
  }
});

// A removal reaches tags outside TagLib's fan-out: MPEG's File::setProperties
// never writes APEv2, whose stale title the union would then read back.
it("a property removal also clears APEv2's copy on both backends", async () => {
  const seed = await mp3With({
    id3v2: [textFrame("TIT2", "V2Title")],
    ape: [apeText("TITLE", "ApeTitle"), apeText("ALBUM", "ApeAlbum")],
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.setProperties({ TITLE: [] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      {
        apeTitle: containsBytes(saved, apeText("TITLE", "ApeTitle")),
        apeAlbum: containsBytes(saved, apeText("ALBUM", "ApeAlbum")),
      },
      `${backend}: APEv2 lost only the removed title`,
    ).toStrictEqual({ apeTitle: false, apeAlbum: true });
    const reopened = await taglib.open(saved);
    try {
      expect(reopened.tag().title, `${backend}: no title reads back`).toBe("");
    } finally {
      reopened.dispose();
    }
  }
});

// When a property is updated, every copy of it is (owner decision,
// 2026-12-16). A stale APEv2 TRACK is not only read by other software: ID3v2's
// "A1" narrows to track 0 and TagLib's tag union falls through to APEv2's 5.
it("a set updates APEv2's copy of the field on both backends", async () => {
  const seed = await mp3With({
    id3v2: [textFrame("TRCK", "5")],
    ape: [apeText("TRACK", "5"), apeText("ALBUM", "ApeAlbum")],
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.setProperties({ TRACKNUMBER: ["A1"] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      {
        oldTrack: containsBytes(saved, apeText("TRACK", "5")),
        newTrack: containsBytes(saved, apeText("TRACK", "A1")),
        album: containsBytes(saved, apeText("ALBUM", "ApeAlbum")),
      },
      `${backend}: APEv2's TRACK followed the edit, its album untouched`,
    ).toStrictEqual({ oldTrack: false, newTrack: true, album: true });
    const reopened = await taglib.open(saved);
    try {
      expect(reopened.tag().track, `${backend}: no stale track`).toBe(0);
    } finally {
      reopened.dispose();
    }
  }
});

it("a FLAC set updates the prepended ID3v2 copy on both backends", async () => {
  const seed = await flacWithPrependedId3([textFrame("TPE1", "OldArtist")]);
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.setProperties({ ARTIST: ["NewArtist"] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      containsBytes(saved, enc.encode("OldArtist")),
      `${backend}: no stale ID3v2 artist on disk`,
    ).toBe(false);
    const reopened = await taglib.open(saved);
    try {
      expect(
        frameTexts(reopened, "TPE1"),
        `${backend}: the ID3v2 copy holds the new artist`,
      ).toContain("NewArtist");
    } finally {
      reopened.dispose();
    }
  }
});

// A non-basic field held only in APEv2 is reported, and removing it reaches
// APEv2 although MPEG's File::setProperties never writes that tag
// (taglib-addh, taglib-7v4u).
it("an APEv2-only composer is reported and removable on both backends", async () => {
  const seed = await mp3With({
    id3v2: [textFrame("TIT2", "V2Title")],
    ape: [apeText("COMPOSER", "ApeComposer")],
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      expect(file.properties().composer, `${backend}: reported`).toStrictEqual([
        "ApeComposer",
      ]);
      file.setProperties({ COMPOSER: [] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      containsBytes(saved, apeText("COMPOSER", "ApeComposer")),
      `${backend}: APEv2's composer is gone`,
    ).toBe(false);
    const reopened = await taglib.open(saved);
    try {
      expect(reopened.properties().composer, `${backend}: none left`).toBe(
        undefined,
      );
    } finally {
      reopened.dispose();
    }
  }
});

// FLAC's File::setProperties writes only the Xiph comment; a removal must
// also clear a prepended ID3v2 tag's copy, or a reader falls back to it.
it("a FLAC property removal also clears the ID3v2 copy on both backends", async () => {
  const seed = await flacWithPrependedId3([textFrame("TIT2", "V2Title")]);
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.setProperties({ TITLE: [] });
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      containsBytes(saved, enc.encode("V2Title")),
      `${backend}: the ID3v2 title is gone from disk`,
    ).toBe(false);
  }
});

// A typed comment is a COMMENT mutation, not a property-map rewrite of the
// read projection: the ID3v1/APEv2 artists are values the caller never named.
it("a typed comment leaves unrelated artists alone on both backends", async () => {
  const seed = await mp3With({
    id3v2: [textFrame("TIT2", "V2Title"), textFrame("TPE1", "V2Artist")],
    ape: [apeText("TITLE", "ApeTitle"), apeText("ARTIST", "ApeArtist")],
    id3v1: {
      title: "V1Title",
      artist: "V1Artist",
      album: "V1Album",
      genre: 17,
    },
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.tag().setComment("New comment");
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      containsBytes(saved, apeText("ARTIST", "ApeArtist")),
      `${backend}: APEv2 ARTIST is untouched`,
    ).toBe(true);
    expect(
      id3v1Field(id3v1AtEnd(saved), 33, 30),
      `${backend}: ID3v1 artist is untouched`,
    ).toStrictEqual("V1Artist");
    const reopened = await taglib.open(saved);
    try {
      expect(
        reopened.tag().comment,
        `${backend}: the comment was written`,
      ).toStrictEqual("New comment");
    } finally {
      reopened.dispose();
    }
  }
});

// setLyrics is a LYRICS mutation. Emscripten used to re-send the whole
// projection beside it, which pushed ID3v2's artist into ID3v1 and APEv2.
it("a lyrics edit leaves unrelated artists alone on both backends", async () => {
  const seed = await mp3With({
    id3v2: [
      textFrame("TIT2", "V2Title"),
      textFrame("TPE1", "V2Artist"),
      lyricsFrame("old lyric"),
    ],
    ape: [apeText("ARTIST", "ApeArtist")],
    id3v1: {
      title: "V1Title",
      artist: "V1Artist",
      album: "V1Album",
      genre: 17,
    },
  });
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed);
    let saved: Uint8Array;
    try {
      file.setLyrics([{ text: "New lyric" }]);
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      containsBytes(saved, apeText("ARTIST", "ApeArtist")),
      `${backend}: APEv2 ARTIST is untouched`,
    ).toBe(true);
    expect(
      id3v1Field(id3v1AtEnd(saved), 33, 30),
      `${backend}: ID3v1 artist is untouched`,
    ).toStrictEqual("V1Artist");
    const reopened = await taglib.open(saved);
    try {
      expect(
        reopened.getLyrics().map((lyric) => lyric.text),
        `${backend}: the lyrics were written`,
      ).toStrictEqual(["New lyric"]);
    } finally {
      reopened.dispose();
    }
  }
});

it("[wasi] save-as through another spelling of the source leaves the live offsets valid", async () => {
  const taglib = await TagLib.initialize({ forceWasmType: "wasi" });
  const seed = await mp3With({
    id3v2: [textFrame("TIT2", "V2Title"), textFrame("TPE1", "V2Artist")],
    id3v1: {
      title: "V1Title",
      artist: "V1Artist",
      album: "V1Album",
      genre: 17,
    },
  });
  const dir = await mkdtemp(join(tmpdir(), "taglib-edit-model-"));
  try {
    const src = join(dir, "seed.mp3");
    await writeFile(src, seed);
    // A spelling that names the same file but is not the same string.
    const spelled = src.replace(/seed\.mp3$/, "./seed.mp3");
    const file = await taglib.open(src);
    try {
      // Grow the ID3v2 tag so a stale ID3v1 offset lands inside the audio.
      file.tag().setTitle("T".repeat(1500));
      await file.saveToFile(spelled);
      const afterSaveAs = new Uint8Array(await readFile(src));
      const audio = audioOnly(afterSaveAs);
      expect(
        file.save({ id3v1: "remove" }),
        "the in-place save after the save-as",
      ).toStrictEqual(true);
      const afterRemove = new Uint8Array(await readFile(src));
      expect(
        id3v1AtEnd(afterRemove),
        "the ID3v1 block is removed",
      ).toBeUndefined();
      expect(
        sameBytes(audioOnly(afterRemove), audio),
        "the audio is byte-identical (no truncation at a stale offset)",
      ).toBe(true);
    } finally {
      file.dispose();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

for (const via of VIAS) {
  it(`${via}: a stripped FLAC ID3 tag stays stripped through the rebuild on both backends`, async () => {
    const seed = await flacWithPrependedId3([textFrame("TPE1", "Id3 Artist")]);
    const dir = await mkdtemp(join(tmpdir(), "taglib-edit-model-"));
    try {
      for (const backend of BACKENDS) {
        const work = join(dir, `${backend}.flac`);
        await writeFile(work, seed);
        const file = await openVia(backend, via, work, 1024);
        const out = join(dir, `${backend}-out.flac`);
        const target = via === "partial save-as" ? work : out;
        try {
          file.stripId3Tags({ v1: false, v2: true });
          expect(
            file.hasId3Tags().v2,
            `${backend}: the live handle reports no ID3v2`,
          ).toStrictEqual(false);
          await file.saveToFile(target);
        } finally {
          file.dispose();
        }
        const saved = new Uint8Array(await readFile(target));
        expect(
          decLatin1.decode(saved.subarray(0, 3)),
          `${backend}: the destination must not start with ID3`,
        ).not.toStrictEqual("ID3");
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
}

for (const via of VIAS) {
  it(`${via}: an MP4 "both" chapter style survives the rebuild on both backends`, async () => {
    // alac.m4a is faststart (moov in the header); a trailing free atom makes
    // it big enough that the partial windows actually splice it.
    const base = new Uint8Array(
      await readFile("tests/test-files/mp4/alac.m4a"),
    );
    const pad = new Uint8Array(8192);
    new DataView(pad.buffer).setUint32(0, 8192);
    pad.set(enc.encode("free"), 4);
    const seed = cat(base, pad);
    const dir = await mkdtemp(join(tmpdir(), "taglib-edit-model-"));
    try {
      for (const backend of BACKENDS) {
        const work = join(dir, `${backend}.m4a`);
        await writeFile(work, seed);
        // The trailing free atom's header must be observable from the header
        // window for the partial-load eligibility walk.
        const file = await openVia(backend, via, work, 4096, 8192);
        const out = join(dir, `${backend}-out.m4a`);
        const target = via === "partial save-as" ? work : out;
        try {
          file.setChapters(
            [{ startTimeMs: 0, endTimeMs: 1000, title: "Intro" }],
            { mp4ChapterStyle: "both" },
          );
          await file.saveToFile(target);
        } finally {
          file.dispose();
        }
        const saved = new Uint8Array(await readFile(target));
        expect(
          containsBytes(saved, enc.encode("chpl")),
          `${backend}: the Nero chpl atom must survive the rebuild`,
        ).toBe(true);
        const reopened = await (
          await TagLib.initialize({ forceWasmType: "wasi" })
        ).open(saved);
        try {
          const chapters = reopened.getChapters();
          expect(chapters.length, `${backend}: chapters present`).toStrictEqual(
            1,
          );
          expect(chapters[0].title).toStrictEqual("Intro");
          expect(chapters[0].source).toStrictEqual("quicktime");
        } finally {
          reopened.dispose();
        }
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
}

// A raw removal followed by a typed write is TWO operations in that order.
// A partial save replays the recorded operations in order, so it must not
// re-apply the superseded removal after the title that replaced it — that
// order loses the title on the destination even though the live handle has it.
for (const via of VIAS) {
  it(`${via}: a typed title written after a raw removal survives the rebuild`, async () => {
    const seed = await mp3With({ id3v2: [textFrame("TIT2", "Old Title")] });
    const dir = await mkdtemp(join(tmpdir(), "taglib-edit-model-"));
    try {
      for (const backend of BACKENDS) {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        const work = join(dir, `${backend}.mp3`);
        await writeFile(work, seed);
        const file = await openVia(backend, via, work, 1024);
        const out = join(dir, `${backend}-out.mp3`);
        const target = via === "partial save-as" ? work : out;
        try {
          file.removeId3v2Frames("TIT2");
          file.tag().setTitle("Replacement");
          expect(
            file.getId3v2Frames("TIT2").length,
            `${backend}: the live handle holds the replacement`,
          ).toStrictEqual(1);
          // "keep" writes ID3v2 only: the ID3v1 duplicate cannot rescue a
          // title the raw removal deleted from ID3v2.
          await file.saveToFile(target, { id3v1: "keep" });
        } finally {
          file.dispose();
        }
        const saved = new Uint8Array(await readFile(target));
        const reopened = await taglib.open(saved);
        try {
          expect(
            reopened.tag().title,
            `${backend}: the destination keeps the replacement`,
          ).toStrictEqual("Replacement");
        } finally {
          reopened.dispose();
        }
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
}

describe("properties() gives every value as text, and nothing else", () => {
  for (const backend of BACKENDS) {
    const mp3 = async (...parts: Uint8Array[]) => {
      const audio = audioOnly(new Uint8Array(await readFile(FIXTURE_PATH.mp3)));
      const [first, ...rest] = parts;
      return cat(first, audio, ...rest);
    };
    const id3 = (...frames: [string, string][]) =>
      id3v2Tag(frames.map(([id, value]) => textFrame(id, value)));
    // iTunes marks a podcast with PCST, which holds four zero bytes.
    const podcast = frame("PCST", new Uint8Array(4));
    const reads = async (source: Uint8Array, key: string) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      try {
        const value = file.properties()[key];
        expect(file.getProperty(key), key).toStrictEqual(value);
        return value;
      } finally {
        file.dispose();
      }
    };
    const edited = async (
      source: Uint8Array,
      edit: (file: AudioFile) => void,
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

    it(`[${backend}] reads what has a text form as that text`, async () => {
      const rock = id3v1Tag({ title: "T", genre: 17 });
      const odd = id3v1Tag({ title: "T", genre: 250, year: "????" });
      expect({
        podcast: await reads(await mp3(id3v2Tag([podcast])), "PODCAST"),
        genre: await reads(await mp3(id3(["TCON", "200"])), "genre"),
        // A genre with a name counts before a number without one.
        besideId3v1: await reads(
          await mp3(id3(["TCON", "200"]), rock),
          "genre",
        ),
        besideId3v2: await reads(
          await mp3(cat(id3(["TCON", "200"]), id3(["TCON", "Rock"]))),
          "genre",
        ),
        id3v1Genre: await reads(await mp3(id3(["TIT2", "T"]), odd), "genre"),
        id3v1Year: await reads(await mp3(id3(["TIT2", "T"]), odd), "date"),
        empty: await reads(await mp3(id3(["TIT2", ""])), "title"),
        emptyCustom: await reads(
          await mp3(id3(["TXXX", "BARCODE\0"])),
          "barcode",
        ),
      }).toStrictEqual({
        podcast: ["1"],
        genre: ["200"],
        besideId3v1: ["Rock"],
        besideId3v2: ["Rock"],
        id3v1Genre: ["250"],
        id3v1Year: ["????"],
        empty: undefined,
        emptyCustom: undefined,
      });
    });

    it(`[${backend}] a map written back as read changes nothing`, async () => {
      const rock = id3v1Tag({ title: "T", genre: 17 });
      const sources = [
        await mp3(id3v2Tag([textFrame("TIT2", "T"), podcast])),
        await mp3(id3(["TIT2", "T"], ["TCON", "200"])),
        await mp3(id3(["TIT2", "T"], ["TCON", "200"]), rock),
        await mp3(cat(id3(["TCON", "200"]), id3(["TCON", "Rock"]))),
        await mp3(id3(["TIT2", "T"], ["TXXX", "BARCODE\0"])),
      ];
      for (const [i, source] of sources.entries()) {
        const saved = await edited(source, () => {});
        const echoed = await edited(source, (file) => {
          file.setProperties(file.properties());
          file.tag().setGenre(file.tag().genre);
        });
        expect(sameBytes(echoed, saved), `source ${i}`).toStrictEqual(true);
      }
    });

    it(`[${backend}] a map copied to another file clears nothing there`, async () => {
      const source = await mp3(
        id3v2Tag([textFrame("TIT2", ""), textFrame("TCON", "200"), podcast]),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const from = await tl.open(source.slice());
      const copied = from.properties();
      from.dispose();
      expect(copied).toStrictEqual({ PODCAST: ["1"], genre: ["200"] });
      for (const format of ["mp3", "flac", "m4a"] as const) {
        const target = await edited(
          new Uint8Array(await readFile(FIXTURE_PATH[format])),
          (file) => file.setProperties({ title: "Keep me", genre: "Jazz" }),
        );
        const bytes = await edited(target, (file) =>
          file.setProperties(copied),
        );
        expect(
          [
            await reads(bytes, "title"),
            await reads(bytes, "genre"),
            await reads(bytes, "PODCAST"),
          ],
          format,
        ).toStrictEqual([["Keep me"], ["200"], ["1"]]);
      }
    });

    it(`[${backend}] an ID3v1 year reads and moves as it is stored`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const about = async (source: Uint8Array) => {
        const file = await tl.open(source.slice());
        const { date } = file.properties();
        const { year } = file.tag();
        const echoed = await edited(source, (f) => {
          f.setProperties(f.properties());
          f.tag().setYear(f.tag().year);
        });
        file.save({ id3v1: "remove" });
        const moved = await tl.open(file.getFileBuffer());
        file.dispose();
        const inId3v2 = moved.properties().date;
        moved.dispose();
        return [date, year, inId3v2, Buffer.compare(echoed, source)];
      };
      const years: Record<string, unknown[]> = {};
      for (const year of [
        "199?",
        "19??",
        "19xx",
        "1 99",
        "+199",
        "99",
        "1999",
      ]) {
        years[year] = await about(
          await mp3(id3(["TIT2", "T"]), id3v1Tag({ title: "T", year })),
        );
      }
      const odd = (year: string) => [[year], 0, [year], 0];
      expect(years).toStrictEqual({
        "199?": odd("199?"),
        "19??": odd("19??"),
        "19xx": odd("19xx"),
        "1 99": odd("1 99"),
        "+199": odd("+199"),
        "99": [["99"], 99, ["99"], 0],
        "1999": [["1999"], 1999, ["1999"], 0],
      });
    });

    it(`[${backend}] an ID3v1 year that is no number gives way to a real one`, async () => {
      const block = (year: string) => id3v1Tag({ title: "T", year });
      const years = async (source: Uint8Array) => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(source.slice());
        try {
          const { year } = readExtendedTag(file);
          return [file.tag().year, file.tag().date, year];
        } finally {
          file.dispose();
        }
      };
      const wavpack = await edited(
        new Uint8Array(await readFile(FIXTURE_PATH.wv)),
        (file) => file.setProperties({ date: [], YEAR: [] }),
      );
      const beside = async (year: string) =>
        years(
          await mp3(
            id3(["TIT2", "T"], ["TXXX", "YEAR\u00001999"]),
            block(year),
          ),
        );
      expect({
        beside: await beside("????"),
        besidePart: await beside("199?"),
        // APEv2 has one place for a date and a YEAR.
        written: await years(
          await edited(cat(wavpack, block("199?")), (file) =>
            file.setProperties({ YEAR: ["1999"] }),
          ),
        ),
      }).toStrictEqual({
        beside: [1999, "1999", 1999],
        besidePart: [1999, "1999", 1999],
        written: [1999, "1999", 1999],
      });
    });

    it(`[${backend}] the first tag with a value counts, also for what TagLib gives as none`, async () => {
      const text = (key: string, value: string) =>
        apev2Tag([apeText(key, value)]);
      expect({
        number: await reads(
          await mp3(id3(["TCON", "200"]), text("Genre", "202")),
          "genre",
        ),
        name: await reads(
          await mp3(id3(["TCON", "200"]), text("Genre", "Rock")),
          "genre",
        ),
        flag: await reads(
          await mp3(id3v2Tag([podcast]), text("PODCAST", "0")),
          "PODCAST",
        ),
      }).toStrictEqual({ number: ["200"], name: ["Rock"], flag: ["1"] });
    });

    it(`[${backend}] clearTags() clears an empty field of a second ID3v2 tag`, async () => {
      const source = await mp3(
        cat(id3(["TIT2", "T"]), id3(["TALB", "A"], ["TCOM", ""])),
      );
      setBufferMode(backend === "emscripten");
      const cleared = await clearTags(source).finally(() =>
        setBufferMode(false),
      );
      expect(containsBytes(cleared, enc.encode("TCOM"))).toStrictEqual(false);
    });

    it(`[${backend}] a podcast flag is set, cleared and removed`, async () => {
      const without = await mp3(id3(["TIT2", "T"]));
      const flagged = await mp3(id3v2Tag([textFrame("TIT2", "T"), podcast]));
      const flag = async (source: Uint8Array, value: string | string[]) =>
        containsBytes(
          await edited(source, (f) => f.setProperties({ PODCAST: value })),
          podcast,
        );
      expect({
        set: await flag(without, "1"),
        // The words an M4A flag takes.
        yes: await flag(without, "true"),
        m4a: await reads(
          await edited(
            new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
            (file) => file.setProperty("PODCAST", "true"),
          ),
          "PODCAST",
        ),
        // A show's name says that it is one.
        named: await flag(without, "My Show"),
        kept: await flag(flagged, "My Show"),
        no: await flag(without, "0"),
        cleared: await flag(flagged, "0"),
        removed: await flag(flagged, []),
      }).toStrictEqual({
        set: true,
        yes: true,
        m4a: ["1"],
        named: true,
        kept: true,
        no: false,
        cleared: false,
        removed: false,
      });
    });

    it(`[${backend}] a podcast edit reaches the flag and a custom field of that name`, async () => {
      const source = await mp3(
        id3v2Tag([podcast, textFrame("TXXX", "PODCAST\u00000")]),
      );
      const bytes = await edited(source, (file) =>
        file.setProperty("PODCAST", "1"),
      );
      expect([
        await reads(bytes, "PODCAST"),
        containsBytes(bytes, podcast),
        containsBytes(bytes, enc.encode("TXXX")),
      ]).toStrictEqual([["1"], true, false]);
    });

    it(`[${backend}] an empty string in a write is no value, in every format`, async () => {
      for (const format of [
        "mp3",
        "flac",
        "m4a",
        "wav",
        "wma",
        "mka",
      ] as const) {
        const source = await edited(
          new Uint8Array(await readFile(FIXTURE_PATH[format])),
          (file) => file.setProperties({ barcode: "1", title: "T" }),
        );
        const bytes = await edited(source, (file) =>
          file.setProperties({ barcode: [""], title: ["", "A", ""] }),
        );
        expect(
          [
            await reads(bytes, "barcode"),
            await reads(bytes, "title"),
            containsBytes(bytes, enc.encode("BARCODE")),
          ],
          format,
        ).toStrictEqual([undefined, ["A"], false]);
      }
    });

    it(`[${backend}] clearTags() reaches what properties() leaves out, in every format that keeps it`, async () => {
      const mark = "ZZQXJ";
      const wide = (text: string) => enc.encode(text.replaceAll(/./g, "$&\0"));
      for (const format of ["mp3", "wav", "m4a", "wv", "wma", "mka"] as const) {
        const spelled = format === "wma" ? wide : (t: string) => enc.encode(t);
        const source = await edited(
          new Uint8Array(await readFile(FIXTURE_PATH[format])),
          (file) => file.setProperty("barcode", mark),
        );
        // No write stores an empty value, so it is blanked in the bytes.
        const value = spelled(mark);
        const at = source.findIndex((_, start) =>
          value.every((byte, offset) => source[start + offset] === byte),
        );
        source.fill(0, at, at + value.length);
        const named = spelled(format === "wma" ? "WM/Barcode" : "BARCODE");
        const saved = await edited(source, () => {});
        setBufferMode(backend === "emscripten");
        const cleared = await clearTags(source).finally(() =>
          setBufferMode(false),
        );
        expect(
          [
            await reads(saved, "barcode"),
            containsBytes(saved, named),
            containsBytes(cleared, named),
          ],
          format,
        ).toStrictEqual([undefined, true, false]);
      }
    });

    it(`[${backend}] clears nothing when tags are copied to another file`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const audio = audioOnly(new Uint8Array(await readFile(FIXTURE_PATH.mp3)));
      const source = cat(
        id3v2Tag([
          ...["TIT2", "TRCK", "TDRC", "TCMP", "TCON"].map((id) =>
            textFrame(id, ""),
          ),
          textFrame("TALB", "New"),
        ]),
        audio,
      );
      const target = cat(
        id3v2Tag([
          textFrame("TIT2", "Title"),
          textFrame("TRCK", "3/12"),
          textFrame("TDRC", "1999"),
          textFrame("TCMP", "1"),
          textFrame("TCON", "Jazz"),
        ]),
        audio,
      );
      setBufferMode(backend === "emscripten");
      const { bytes } = await applyTags(target, await readTags(source)).finally(
        () => setBufferMode(false),
      );
      const file = await tl.open(bytes);
      try {
        expect(file.properties()).toStrictEqual({
          album: ["New"],
          compilation: ["1"],
          date: ["1999"],
          genre: ["Jazz"],
          title: ["Title"],
          trackNumber: ["3/12"],
        });
      } finally {
        file.dispose();
      }
    });
  }
});

describe("a save writes only what was asked for", () => {
  // `frame()` writes ID3v2.4; these sizes are the same in ID3v2.3.
  const asVersion = (tag: Uint8Array, version: 3 | 4) => {
    const out = tag.slice();
    out[3] = version;
    return out;
  };
  for (const backend of BACKENDS) {
    const saved = async (
      source: Uint8Array,
      edit: (file: AudioFile) => void = () => {},
      options?: SaveOptions,
    ) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      try {
        edit(file);
        expect(file.save(options)).toStrictEqual(true);
        return file.getFileBuffer();
      } finally {
        file.dispose();
      }
    };
    const about = (bytes: Uint8Array) => ({
      id3v2: bytes[3],
      id3v1: id3v1AtEnd(bytes) !== undefined,
    });
    const audio = async () =>
      audioOnly(new Uint8Array(await readFile(FIXTURE_PATH.mp3)));
    const titled = async (version: 3 | 4, ...end: Uint8Array[]) =>
      cat(
        asVersion(id3v2Tag([textFrame("TIT2", "T")]), version),
        await audio(),
        ...end,
      );

    it(`[${backend}] without an edit, every format keeps its bytes`, async () => {
      for (const format of FORMATS) {
        const source = new Uint8Array(await readFile(FIXTURE_PATH[format]));
        const echo = (file: AudioFile) => {
          file.setProperties(file.properties());
          file.tag().setTitle(file.tag().title);
          file.setPictures(file.getPictures());
        };
        expect(
          [
            sameBytes(await saved(source), source),
            sameBytes(await saved(source, echo), source),
          ],
          format,
        ).toStrictEqual([true, true]);
      }
      for (const source of [
        await titled(3),
        await titled(4),
        await titled(3, id3v1Tag({ title: "Old" })),
        cat(await audio(), id3v1Tag({ title: "Only here" })),
      ]) {
        expect(sameBytes(await saved(source), source)).toStrictEqual(true);
      }
    });

    it(`[${backend}] the ID3v2 version changes with an edit or on request`, async () => {
      const edit = (file: AudioFile) => file.tag().setTitle("New");
      const none = () => {};
      expect({
        unedited: (await saved(await titled(3)))[3],
        edited: (await saved(await titled(3), edit))[3],
        asked: (await saved(await titled(3), none, { id3v2Version: 4 }))[3],
        older: (await saved(await titled(4), none, { id3v2Version: 3 }))[3],
        kept: (await saved(await titled(3), edit, { id3v2Version: 3 }))[3],
      }).toStrictEqual({ unedited: 3, edited: 4, asked: 4, older: 3, kept: 3 });
    });

    it(`[${backend}] an ID3v1 tag is updated where there is one, and made on request`, async () => {
      const edit = (file: AudioFile) => file.tag().setTitle("New");
      const block = id3v1Tag({ title: "Old", artist: "Only here" });
      const updated = await saved(await titled(4, block), edit);
      const fields = id3v1AtEnd(updated);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(updated);
      const artistFrames = file.getId3v2Frames("TPE1").length;
      file.dispose();
      expect({
        none: about(await saved(await titled(4), edit)),
        asked: about(
          await saved(await titled(4), () => {}, { id3v1: "write" }),
        ),
        title: id3v1Field(fields, 3, 30),
        artist: id3v1Field(fields, 33, 30),
        artistFrames,
        kept: id3v1Field(
          id3v1AtEnd(
            await saved(await titled(4, block), edit, { id3v1: "keep" }),
          ),
          3,
          30,
        ),
      }).toStrictEqual({
        none: { id3v2: 4, id3v1: false },
        asked: { id3v2: 4, id3v1: true },
        title: "New",
        artist: "Only here",
        artistFrames: 0,
        kept: "Old",
      });
    });

    it(`[${backend}] an ID3v1 option alone leaves the ID3v2 tag as it is`, async () => {
      const none = () => {};
      const tag = await titled(3);
      const block = id3v1Tag({ title: "T" });
      const bytes = {
        made: await saved(tag, none, { id3v1: "write" }),
        removed: await saved(cat(tag, block), none, { id3v1: "remove" }),
        nothingToRemove: await saved(tag, none, { id3v1: "remove" }),
      };
      expect({
        made: [
          bytes.made.length,
          sameBytes(bytes.made.subarray(0, tag.length), tag),
          id3v1Field(id3v1AtEnd(bytes.made), 3, 30),
        ],
        removed: sameBytes(bytes.removed, tag),
        nothingToRemove: sameBytes(bytes.nothingToRemove, tag),
      }).toStrictEqual({
        made: [tag.length + 128, true, "T"],
        removed: true,
        nothingToRemove: true,
      });
    });

    it(`[${backend}] an ID3v2.2 tag loses nothing either`, async () => {
      const tag = (fields: [string, string][]) => {
        const body = cat(
          ...fields.map(([id, text]) => {
            const data = enc.encode(text);
            return cat(
              enc.encode(id),
              new Uint8Array([0, 0, data.length]),
              data,
            );
          }),
        );
        const size = [0, 0, body.length >> 7, body.length & 0x7f];
        return cat(enc.encode("ID3"), new Uint8Array([2, 0, 0, ...size]), body);
      };
      const fields: [string, string][] = [
        ["TT2", "\u0000T"],
        ["TYE", "\u00001999"],
        ["TDA", "\u00000302"],
        ["TIM", "\u00001530"],
        ["RVA", "\u0003\u0010\u0001\u0001\u0001\u0001"],
        ["EQU", "\u0010\u0000\u0001\u0002"],
        ["TSI", "\u000012345"],
        ["LNK", "TT2http://x\u0000id"],
      ];
      const edit = (file: AudioFile) => file.setProperty("composer", "Edited");
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const upgraded = await tl.open(
        await saved(cat(tag(fields), await audio()), edit),
      );
      try {
        expect({
          date: upgraded.properties().date,
          kept: ["RVAD", "EQUA", "TSIZ", "LINK"].map((id) =>
            upgraded
              .getId3v2Frames(id)
              .map(({ data }) => decLatin1.decode(data)),
          ),
        }).toStrictEqual({
          date: ["1999-02-03 15:30"],
          kept: fields.slice(4).map(([, text]) => [text]),
        });
      } finally {
        upgraded.dispose();
      }
      // A field without a name in ID3v2.4 cannot be kept, so nothing is written.
      for (const id of ["CRM", "XYZ"]) {
        const source = cat(tag([...fields, [id, "data"]]), await audio());
        const file = await tl.open(source.slice());
        try {
          edit(file);
          expectThrows(() => file.save(), "SAVE_REFUSED", id);
          expect(file.getId3v2Frames(id)).toHaveLength(1);
          file.removeId3v2Frames(id);
          expect(file.save()).toStrictEqual(true);
          expect(file.getId3v2Frames("RVAD")).toHaveLength(1);
        } finally {
          file.dispose();
        }
      }
    });

    it(`[${backend}] a date edit leaves no part of the old date behind`, async () => {
      const dated = async (frames: [string, string][], date: string) => {
        const tag = id3v2Tag(frames.map(([id, text]) => textFrame(id, text)));
        const bytes = await saved(
          cat(asVersion(tag, 3), await audio()),
          (file) => file.setProperty("date", date),
          { id3v2Version: 3 },
        );
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(bytes);
        const shown = file.getProperty("date");
        file.dispose();
        return shown;
      };
      expect([
        await dated(
          [
            ["TYER", "1999"],
            ["TDAT", "3 Feb"],
          ],
          "2010-05-06",
        ),
        await dated(
          [
            ["TYER", "1999"],
            ["TIME", "1020"],
          ],
          "2010-05-06",
        ),
        await dated([["TDAT", "0302"]], "2010-05-06"),
        await dated([["TDAT", "0302"]], "2010"),
      ]).toStrictEqual([
        ["2010-05-06"],
        ["2010-05-06"],
        ["2010-05-06"],
        ["2010"],
      ]);
    });

    it(`[${backend}] a date edit leaves no protected part of the old date behind`, async () => {
      const day = textFrame("TDAT", "0302");
      day[9] = 0x20; // ID3v2.3: grouped, so its bytes are kept.
      const bytes = await saved(
        cat(asVersion(id3v2Tag([day]), 3), await audio()),
        (file) => file.setProperty("date", "2010"),
        { id3v2Version: 3 },
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(bytes);
      const shown = file.getProperty("date");
      file.dispose();
      expect(shown).toStrictEqual(["2010"]);
    });

    it(`[${backend}] an unrelated edit keeps what did not get into the date`, async () => {
      const kept = async (fields: Record<string, string>, left: string) => {
        const tag = id3v2Tag(
          Object.entries(fields).map(([id, text]) => textFrame(id, text)),
        );
        const bytes = await saved(
          cat(asVersion(tag, 3), await audio()),
          (file) => file.tag().setTitle("New"),
          { id3v2Version: 3 },
        );
        return containsBytes(bytes, enc.encode(left));
      };
      expect([
        await kept({ TYER: "1999", TDAT: "0302", TIME: "15:30" }, "15:30"),
        await kept({ TYER: "2003-05", TDAT: "0607" }, "0607"),
      ]).toStrictEqual([true, true]);
    });

    it(`[${backend}] a day and time without a year stay when the ID3v1 year moves to ID3v2`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const v1 = new Uint8Array(128);
      v1.set(enc.encode("TAG"));
      v1.set(enc.encode("2001"), 93);
      v1[127] = 255;
      const held = id3v2Tag([
        textFrame("TDAT", "3112"),
        textFrame("TIME", "1530"),
      ]);
      for (const tag of [held, asVersion(held, 3)]) {
        for (const as of [
          {},
          { id3v2Version: 3 },
          { id3v2Version: 4 },
        ] as const) {
          const file = await tl.open(
            await saved(cat(tag, await audio(), v1), () => {}, {
              id3v1: "remove",
              ...as,
            }),
          );
          const kept = file.getId3v2Frames("PRIV").map(({ data }) => {
            const [owner, body] = Buffer.from(data).toString().split("\0");
            return [owner, body.slice(1)];
          });
          const about = [file.getProperty("date"), ...kept];
          file.dispose();
          expect(about, `v2.${tag[3]} as ${JSON.stringify(as)}`).toStrictEqual([
            ["2001"],
            ["taglib-wasm:TDAT", "3112"],
            ["taglib-wasm:TIME", "1530"],
          ]);
        }
      }
    });

    it(`[${backend}] a save as ID3v2.3 reads as before, whatever older fields the tag holds`, async () => {
      type Body = string | Uint8Array;
      type Fields = [string, Body][];
      const raw = (body: Body) =>
        typeof body === "string" ? enc.encode(`\u0003${body}`) : body;
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const older = async (
        version: 3 | 4,
        fields: Fields,
        edit: (file: AudioFile) => void = (f) => f.tag().setTitle("New"),
      ) => {
        const tag = id3v2Tag(fields.map(([id, body]) => frame(id, raw(body))));
        const bytes = await saved(
          cat(version === 3 ? asVersion(tag, 3) : tag, await audio()),
          edit,
          { id3v2Version: 3 },
        );
        const file = await tl.open(bytes);
        const { title: _, ...shown } = file.properties();
        file.dispose();
        return { shown, bytes };
      };
      const full = "2003-05-06T10:20";
      const shownFull = { date: ["2003-05-06 10:20"] };
      const bare = Uint8Array.of(1, 0x30, 0, 0x33, 0, 0x30, 0, 0x32, 0);
      const invalid = Uint8Array.of(3, 0xff, 0xfe, 0x30, 0x33);
      // What the tag holds, what it shows, and the older fields moved aside.
      const cases: [Fields, Record<string, string[]>, Body[]][] = [
        // The day and time are not those of the date.
        [
          [
            ["TDRC", full],
            ["TDAT", "0102"],
            ["TIME", "1530"],
          ],
          shownFull,
          ["0102", "1530"],
        ],
        [
          [
            ["TDRC", "1999"],
            ["TDAT", "0302"],
          ],
          { date: ["1999"] },
          ["0302"],
        ],
        [
          [
            ["TYER", "1999"],
            ["TDAT", "0302"],
          ],
          { date: ["1999"] },
          ["0302"],
        ],
        [
          [
            ["TDRC", "1999-02-03"],
            ["TIME", "1530"],
          ],
          { date: ["1999-02-03"] },
          ["1530"],
        ],
        // Text that cannot be decoded keeps its bytes.
        [
          [
            ["TDRC", full],
            ["TDAT", bare],
          ],
          shownFull,
          [bare],
        ],
        [
          [
            ["TDRC", full],
            ["TDAT", invalid],
          ],
          shownFull,
          [invalid],
        ],
        // Also when they say the same, or there is nothing to join.
        [
          [
            ["TDRC", full],
            ["TDAT", "0605"],
            ["TIME", "1020"],
          ],
          shownFull,
          ["0605", "1020"],
        ],
        [
          [
            ["TDRC", "1999"],
            ["TIME", "1530"],
          ],
          { date: ["1999"] },
          ["1530"],
        ],
        // ID3v2.4 reads a TYER as one more date.
        [
          [
            ["TDRC", "2003-05-06"],
            ["TYER", "1999"],
          ],
          { date: ["2003-05-06", "1999"] },
          [],
        ],
        [
          [
            ["TYER", "1999"],
            ["TDRC", "2003-05-06"],
          ],
          { date: ["1999", "2003-05-06"] },
          [],
        ],
        [
          [
            ["TYER", "1999"],
            ["TXXX", "DATE\x002003-05"],
          ],
          { date: ["1999", "2003-05"] },
          [],
        ],
        // The same for the original date and the credits.
        [
          [
            ["TORY", "1999"],
            ["TDOR", "2003"],
          ],
          { originalDate: ["2003"] },
          ["1999"],
        ],
        [
          [
            ["TORY", "1999"],
            ["TDOR", "unknown"],
          ],
          { originalDate: ["unknown"] },
          ["1999"],
        ],
        [[["TORY", "1999"]], {}, ["1999"]],
        [
          [
            ["IPLS", "producer\0Quincy"],
            ["TIPL", "producer\0P"],
          ],
          { producer: ["P"] },
          ["producer\0Quincy"],
        ],
        [
          [
            ["IPLS", "producer\0Quincy"],
            ["TXXX", "PRODUCER\0P"],
          ],
          { producer: ["P"] },
          ["producer\0Quincy"],
        ],
      ];
      for (const [fields, shown, aside] of cases) {
        for (const edit of [undefined, () => {}]) {
          const out = await older(4, fields, edit);
          const moved = fields
            .filter(([id, body]) =>
              containsBytes(
                out.bytes,
                cat(enc.encode(`taglib-wasm:${id}\0`), raw(body)),
              ),
            )
            .map(([, body]) => body);
          expect(
            { shown: out.shown, aside: moved },
            JSON.stringify(fields),
          ).toStrictEqual({ shown, aside });
        }
      }
      // A date written past the properties takes in no older day either.
      const month: Fields = [
        ["TYER", "1999-02"],
        ["TDAT", "0607"],
      ];
      const rewritten = await older(3, month, (f) =>
        f.setId3v2Frames("TDRC", [enc.encode("\x002005")]),
      );
      expect(rewritten.shown).toStrictEqual({ date: ["2005"] });
      // A cleared value does not come back as an older one.
      const cleared = await older(
        4,
        [
          ["TORY", "1999"],
          ["TDOR", "2003"],
        ],
        (f) => f.setProperty("originalDate", ""),
      );
      expect(cleared.shown).toStrictEqual({});
    });

    it(`[${backend}] an edit keeps the older date fields of an ID3v2.4 tag`, async () => {
      const source = cat(
        id3v2Tag([
          textFrame("TDRC", "2003-05-06T10:20"),
          textFrame("TDAT", "0102"),
          textFrame("TIME", "1530"),
        ]),
        await audio(),
      );
      const bytes = await saved(source, (f) => f.tag().setTitle("New"));
      expect(
        ["TDAT", "TIME"].map((id) => containsBytes(bytes, enc.encode(id))),
      ).toStrictEqual([true, true]);
    });

    it(`[${backend}] a compressed older field is kept, within the limit on inflating`, async () => {
      const packed = (id: string, content: Uint8Array) => {
        const body = cat(synchsafe(content.length), deflateSync(content));
        return cat(
          enc.encode(id),
          synchsafe(body.length),
          Uint8Array.of(0, 0x09),
          body,
        );
      };
      const adjustment = packed("RVAD", enc.encode("adjustment"));
      const one = cat(id3v2Tag([adjustment]), await audio());
      const bytes = await saved(one, (f) => f.tag().setTitle("New"));
      expect(containsBytes(bytes, adjustment)).toBe(true);

      // 1.2 GB when each is inflated.
      const bomb = packed("RVAD", new Uint8Array(60 * 1024 * 1024));
      const many = cat(
        id3v2Tag(Array.from({ length: 20 }, () => bomb)),
        await audio(),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const start = cpuTime();
      const file = await tl.open(many);
      const took = cpuTime() - start;
      file.dispose();
      expect(took).toBeLessThan(1500);
    });

    it(`[${backend}] clearing the ratings removes one that does not read as a rating`, async () => {
      const source = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const rated = await saved(source, (file) =>
        file.setProperty("RATING", "3/5"),
      );
      const bytes = await saved(rated, (file) => {
        expect(file.getRatings()).toStrictEqual([]);
        file.setRatings([]);
      });
      expect(containsBytes(bytes, enc.encode("RATING="))).toBe(false);
    });

    it(`[${backend}] a save after a partial save-as is no edit`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-step1-"));
      try {
        const [second, third] = ["b.mp3", "c.mp3"].map((n) => join(dir, n));
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const source = cat(await titled(3), new Uint8Array(2_000_000));
        const file = await tl.open(
          new File([new Uint8Array(source)], "a.mp3"),
          {
            partial: true,
          },
        );
        file.tag().setTitle("New");
        await file.saveToFile(second, { id3v2Version: 3 });
        await file.saveToFile(third);
        file.dispose();
        expect(
          sameBytes(
            new Uint8Array(await readFile(third)),
            new Uint8Array(await readFile(second)),
          ),
        ).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] a date part that cannot be converted stays`, async () => {
      const source = cat(
        asVersion(
          id3v2Tag([textFrame("TIT2", "T"), textFrame("TDAT", "3 Feb")]),
          3,
        ),
        await audio(),
      );
      const bytes = await saved(source, (f) => f.tag().setTitle("New"));
      expect(containsBytes(bytes, enc.encode("3 Feb"))).toStrictEqual(true);
    });

    it(`[${backend}] an upgrade to ID3v2.4 converts what has a new form and copies the rest`, async () => {
      const old = [
        ["RVAD", "\u0003\u0010\u0001\u0001\u0001\u0001"],
        ["EQUA", "\u0010\u0000\u0001\u0002"],
        ["TRDA", "\u0000June 4-7"],
        ["TSIZ", "\u000012345"],
        ["NCON", "vendor"],
      ] as const;
      const source = cat(
        asVersion(
          id3v2Tag([
            ...["TIT2", "T", "TYER", "1999", "TDAT", "0302"].flatMap(
              (id, i, all) => (i % 2 ? [] : [textFrame(id, all[i + 1])]),
            ),
            ...old.map(([id, body]) => frame(id, enc.encode(body))),
          ]),
          3,
        ),
        await audio(),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      let bytes = source;
      for (const title of ["One", "Two"]) {
        bytes = await saved(bytes, (file) => file.tag().setTitle(title));
      }
      const file = await tl.open(bytes);
      try {
        expect({
          version: bytes[3],
          date: file.properties().date,
          old: old.map(([id]) => [
            id,
            file.getId3v2Frames(id).map(({ data }) => decLatin1.decode(data)),
          ]),
        }).toStrictEqual({
          version: 4,
          date: ["1999-02-03"],
          old: old.map(([id, body]) => [id, [body]]),
        });
      } finally {
        file.dispose();
      }
    });
  }
});

describe("removing a tag loses no value that was shown", () => {
  for (const backend of BACKENDS) {
    const opened = async <T>(source: Uint8Array, use: (f: AudioFile) => T) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      try {
        return use(file);
      } finally {
        file.dispose();
      }
    };
    const shown = (file: AudioFile) => ({
      ...file.properties(),
      lyrics: file.getLyrics().map(({ text }) => text),
    });
    /** What a file shows before `edit`, after it, and once saved and reopened. */
    const around = async (
      source: Uint8Array,
      edit: (file: AudioFile) => void,
      options?: SaveOptions,
    ) => {
      const [before, after, saved] = await opened(source, (file) => {
        const first = shown(file);
        edit(file);
        const then = shown(file);
        expect(file.save(options)).toStrictEqual(true);
        return [first, then, file.getFileBuffer()] as const;
      });
      return { before, after, saved, reopened: await opened(saved, shown) };
    };
    /** A FLAC whose own tag holds a title, an artist and track 3 alone. */
    const flac = async (...tags: Uint8Array[]) => {
      const own = await opened(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        (file) => {
          const empty: [string, string[]][] = Object.keys(
            file.properties(),
          ).map((key) => [key, []]);
          file.setProperties({
            ...Object.fromEntries(empty),
            title: "Own",
            artist: "Own",
            trackNumber: "3",
          });
          file.save();
          return file.getFileBuffer();
        },
      );
      return cat(...tags, own);
    };
    /** The same without a field in its own tag. */
    const untagged = async (tag: Uint8Array) => {
      const plain = await opened(await flac(), (file) => {
        file.setProperties({ title: [], artist: [], trackNumber: [] });
        file.save();
        return file.getFileBuffer();
      });
      return cat(tag, plain);
    };
    const others = () =>
      id3v2Tag([
        textFrame("TIT2", "Other"),
        textFrame("TCOM", "Composer"),
        textFrame("TXXX", "ALBUM ARTIST\u0000Various"),
        textFrame("TXXX", "Mine\u0000Custom"),
        textFrame("TCON", "200"),
        textFrame("TRCK", "03/12"),
        textFrame("TDRC", "1999-02-03"),
        frame("PCST", new Uint8Array(4)),
        lyricsFrame("Words"),
      ]);
    const odd = { artist: "V1", album: "V1Album", year: "????", genre: 250 };

    it(`[${backend}] stripId3Tags() on a FLAC`, async () => {
      const cases: [Uint8Array, { v1?: boolean; v2?: boolean } | undefined][] =
        [
          [await flac(others()), undefined],
          [await untagged(others()), undefined],
          [await flac(others(), id3v2Tag([textFrame("TALB", "2nd")])), {}],
          [cat(await flac(others()), id3v1Tag(odd)), undefined],
          [cat(await flac(others()), id3v1Tag(odd)), { v1: true, v2: false }],
          [cat(await flac(others()), id3v1Tag(odd)), { v1: false, v2: true }],
          [cat(await flac(), id3v1Tag(odd)), { v1: true }],
        ];
      for (const [i, [source, which]] of cases.entries()) {
        const { before, after, saved, reopened } = await around(source, (f) =>
          f.stripId3Tags(which),
        );
        expect({ after, reopened }, `case ${i}`).toStrictEqual({
          after: before,
          reopened: before,
        });
        expect(
          [
            containsBytes(saved.subarray(0, 3), enc.encode("ID3")),
            id3v1AtEnd(saved) !== undefined,
          ],
          `case ${i}`,
        ).toStrictEqual([
          i === 4,
          // Only the tag that stays.
          i === 5,
        ]);
      }
    });

    it(`[${backend}] the value that was shown, not the one left in another tag`, async () => {
      const own = await flac(id3v2Tag([textFrame("TALB", "Shown")]));
      const { saved, reopened } = await around(
        cat(own, id3v1Tag({ album: "Hidden" })),
        (file) => file.stripId3Tags({ v1: false, v2: true }),
      );
      expect([
        reopened.album,
        id3v1Field(id3v1AtEnd(saved), 63, 30),
      ]).toStrictEqual([["Shown"], "Hidden"]);
    });

    it(`[${backend}] id3v1: "remove" on an MP3`, async () => {
      const block = {
        title: "T1",
        artist: "A1",
        album: "L1",
        year: "1999",
        comment: "C1",
        genre: 17,
      };
      const sources = [
        await mp3With({ id3v1: block }),
        await mp3With({ id3v2: [textFrame("TIT2", "T")], id3v1: block }),
        await mp3With({ id3v2: [textFrame("TIT2", "T")], id3v1: odd }),
        await mp3With({ id3v2: [textFrame("TCON", "200")], id3v1: block }),
        await mp3With({
          id3v2: [textFrame("TIT2", "T")],
          ape: [apeText("Artist", "Ape")],
          id3v1: block,
        }),
      ];
      for (const id3v2Version of [3, 4] as const) {
        for (const [i, source] of sources.entries()) {
          const { before, saved, reopened } = await around(source, () => {}, {
            id3v1: "remove",
            id3v2Version,
          });
          expect(
            [reopened, id3v1AtEnd(saved)],
            `source ${i}, ID3v2.${id3v2Version}`,
          ).toStrictEqual([before, undefined]);
        }
      }
    });

    it(`[${backend}] a total beside a number that states none`, async () => {
      const total = (key: string, value: string) =>
        textFrame("TXXX", `${key}\u0000${value}`);
      const after = async (...frames: Uint8Array[]) => {
        const { reopened } = await around(
          await untagged(id3v2Tag(frames)),
          (file) => file.stripId3Tags(),
        );
        const { trackNumber, totalTracks, discNumber, totalDiscs } = reopened;
        return [trackNumber, totalTracks, discNumber, totalDiscs];
      };
      const own = await around(
        await mp3With({
          id3v2: [total("TOTALTRACKS", "0")],
          id3v1: { title: "T", track: 5 },
        }),
        () => {},
        { id3v1: "remove" },
      );
      expect({
        zero: await after(
          textFrame("TRCK", "3/0"),
          total("TOTALTRACKS", "12"),
          textFrame("TPOS", "1/0"),
          total("DISCTOTAL", "2"),
        ),
        open: await after(
          textFrame("TRCK", "3/"),
          total("TRACKTOTAL", "12"),
          textFrame("TPOS", "1/"),
          total("DISCTOTAL", "2"),
        ),
        // "0" states no total, so the number gets none.
        none: own.reopened.trackNumber,
      }).toStrictEqual({
        zero: [["3"], ["12"], ["1"], ["2"]],
        open: [["3"], ["12"], ["1"], ["2"]],
        none: ["5"],
      });
    });

    for (const via of VIAS) {
      it(`[${backend}] ${via}`, async () => {
        const dir = await mkdtemp(join(tmpdir(), "taglib-tag-removal-"));
        try {
          const cases = [
            ["flac", cat(await flac(others()), id3v1Tag(odd)), undefined],
            [
              "mp3",
              await mp3With({
                id3v2: [textFrame("TIT2", "T")],
                id3v1: { artist: "V1", genre: 17 },
              }),
              { id3v1: "remove" },
            ],
          ] as const;
          for (const [format, source, options] of cases) {
            const work = join(dir, `${backend}.${format}`);
            await writeFile(work, source);
            const file = await openVia(backend, via, work, 4096);
            const target =
              via === "partial save-as" ? work : join(dir, `out.${format}`);
            try {
              file.stripId3Tags();
              await file.saveToFile(target, options);
            } finally {
              file.dispose();
            }
            const saved = new Uint8Array(await readFile(target));
            expect(
              [await opened(saved, shown), id3v1AtEnd(saved)],
              format,
            ).toStrictEqual([await opened(source, shown), undefined]);
          }
        } finally {
          await rm(dir, { force: true, recursive: true });
        }
      });
    }

    it(`[${backend}] a field that was cleared stays gone`, async () => {
      const cleared = await around(await flac(others()), (file) => {
        file.setProperties({ composer: [], Mine: [] });
        file.setLyrics([]);
        file.stripId3Tags();
      });
      const {
        composer: _c,
        MINE: _m,
        ...rest
      }: Record<string, unknown> = cleared.before;
      expect(cleared.reopened).toStrictEqual({ ...rest, lyrics: [] });
      const mp3 = await around(
        await mp3With({
          id3v2: [textFrame("TIT2", "T")],
          id3v1: { title: "T", artist: "V1" },
        }),
        (file) => file.removeProperty("artist"),
        { id3v1: "remove" },
      );
      expect(mp3.reopened).toStrictEqual({ title: ["T"], lyrics: [] });
    });

    it(`[${backend}] and an unchanged value is copied nowhere`, async () => {
      const sources = [
        await flac(others()),
        cat(await flac(others()), id3v1Tag(odd)),
        await mp3With({
          id3v2: [textFrame("TIT2", "T")],
          ape: [
            apeText("Podcast", "My Show"),
            apeText("Genre", "Jazz\u0000200"),
            apeText("Track", "0/12"),
            apeText("Composer", "Ape"),
          ],
        }),
      ];
      const echoes: ((file: AudioFile) => void)[] = [
        (file) => file.setProperties(file.properties()),
        (file) => mergeTagUpdates(file, readExtendedTag(file)),
        (file) => file.setLyrics(file.getLyrics()),
        (file) => {
          const tag = file.tag();
          tag.setGenre(tag.genre);
          tag.setYear(tag.year);
          tag.setTrack(tag.track);
          tag.setAlbum(tag.album);
        },
      ];
      for (const [i, source] of sources.entries()) {
        const plain = await around(source, () => {});
        for (const [j, echo] of echoes.entries()) {
          const echoed = await around(source, echo);
          expect(
            [echoed.reopened, sameBytes(echoed.saved, plain.saved)],
            `source ${i}, echo ${j}`,
          ).toStrictEqual([plain.before, true]);
        }
      }
    });
  }
});

describe("values written back as they were read change no tag", () => {
  const title = (value: string) => textFrame("TIT2", value);
  for (const backend of BACKENDS) {
    // The way the docs give to make all tags agree (taglib-mfmy.49.5).
    it(`[${backend}] a field cleared, then set, is left in one tag`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const flac = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      flac.setProperty("title", "Blue");
      flac.save();
      const sources = {
        flac: cat(id3v2Tag([title("Other")]), flac.getFileBuffer()),
        mp3: await mp3With({
          id3v2: [title("Blue")],
          ape: [apeText("Title", "Other")],
          id3v1: { title: "Other" },
        }),
      };
      flac.dispose();
      const ways: ((file: AudioFile) => void)[] = [
        (file) => {
          const shown = file.getProperty("title") ?? [];
          file.setProperty("title", "");
          file.setProperties({ title: shown });
        },
        (file) => {
          const shown = file.tag().title;
          file.tag().setTitle("");
          file.tag().setTitle(shown);
        },
      ];
      for (const [name, source] of Object.entries(sources)) {
        for (const way of ways) {
          const file = await tl.open(source.slice());
          expect(file.getProperty("title"), name).toStrictEqual(["Blue"]);
          way(file);
          file.save();
          const bytes = file.getFileBuffer();
          expect(
            {
              shown: file.getProperty("title"),
              others: containsBytes(bytes, enc.encode("Other")),
              frames: file.getId3v2Frames("TIT2").length,
            },
            name,
          ).toStrictEqual({
            shown: ["Blue"],
            others: false,
            frames: name === "mp3" ? 1 : 0,
          });
          file.dispose();
        }
      }
    });

    it(`[${backend}] a custom text without a name is no property, and clearTags() removes it`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = await mp3With({
        id3v2: [title("Blue"), textFrame("TXXX", "\0Nameless")],
      });
      const about = async (bytes: Uint8Array) => {
        const file = await tl.open(bytes.slice());
        const shown = JSON.stringify(file.properties()).includes("Nameless");
        const frames = file.getId3v2Frames("TXXX").length;
        file.dispose();
        return { shown, frames };
      };
      setBufferMode(backend === "emscripten");
      const cleared = await clearTags(source).finally(() =>
        setBufferMode(false),
      );
      expect([await about(source), await about(cleared)]).toStrictEqual([
        { shown: false, frames: 1 },
        { shown: false, frames: 0 },
      ]);
    });

    const about = async (
      source: Uint8Array,
      marks: string[],
      edit: (file: AudioFile) => void,
    ) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      try {
        edit(file);
        // FLAC has no such option, and ignores it.
        file.save({ id3v1: "write" });
        const bytes = file.getFileBuffer();
        return marks.filter((mark) => containsBytes(bytes, enc.encode(mark)));
      } finally {
        file.dispose();
      }
    };
    const echo = (file: AudioFile) => file.setProperties(file.properties());
    const typed = (file: AudioFile) => {
      file.tag().setTitle(file.tag().title);
      file.setProperty("title", file.getProperty("title")?.[0] ?? "");
    };
    const real = (file: AudioFile) => file.setProperty("title", "Red");
    const flacOf = async (...tags: Uint8Array[][]) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      try {
        file.setProperty("title", "Blue");
        file.save();
        return cat(...tags.map(id3v2Tag), file.getFileBuffer());
      } finally {
        file.dispose();
      }
    };
    const cases: [string, () => Promise<Uint8Array>, string[]][] = [
      ["a FLAC with an ID3v2 tag", () => flacOf([title("Other")]), ["Other"]],
      [
        "a FLAC with two ID3v2 tags",
        () => flacOf([title("Other")], [title("Third")]),
        ["Other", "Third"],
      ],
      [
        "an MP3 with APEv2 and ID3v1 tags",
        () =>
          mp3With({
            id3v2: [title("Blue"), textFrame("TRCK", "3/12")],
            ape: [apeText("Title", "Other"), apeText("Track", "7/98765")],
            id3v1: { title: "Third" },
          }),
        ["Other", "Third", "98765"],
      ],
    ];
    for (const [name, source, others] of cases) {
      it(`[${backend}] ${name}`, async () => {
        const bytes = await source();
        const marks = ["Blue", "Red", ...others];
        const titles = others.filter((mark) => mark !== "98765");
        expect({
          echo: await about(bytes, marks, echo),
          typed: await about(bytes, marks, typed),
          real: await about(bytes, ["Blue", "Red", ...titles], real),
        }).toStrictEqual({
          echo: ["Blue", ...others],
          typed: ["Blue", ...others],
          real: ["Red"],
        });
      });
    }

    it(`[${backend}] but fill a field the format's own tag lacks`, async () => {
      const source = await flacOf([title("Other"), textFrame("TCOM", "Only")]);
      expect(
        await about(source, ["Blue", "Only"], (file) => {
          echo(file);
          file.stripId3Tags({ v2: true });
        }),
      ).toStrictEqual(["Blue", "Only"]);
    });

    it(`[${backend}] pictures beside an APEv2 cover`, async () => {
      const picture = (mark: string) =>
        cat(
          new Uint8Array([0]),
          enc.encode("image/png\0"),
          new Uint8Array([3, 0]),
          enc.encode(mark),
        );
      const cover = apeText("Cover Art (Front)", "c.png\0ApeArt");
      cover[4] = 2;
      const source = await mp3With({
        id3v2: [title("T"), frame("APIC", picture("OwnArt"))],
        ape: [cover],
      });
      const marks = ["OwnArt", "ApeArt"];
      expect([
        await about(source, marks, (f) => f.setPictures(f.getPictures())),
        await about(source, marks, (f) => f.removePictures()),
      ]).toStrictEqual([marks, []]);
    });

    it(`[${backend}] ratings and chapters of an M4A stored twice`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      seed.setMP4FreeformItems(
        ["RATING", "rating"].map((name, i) => ({
          mean: "com.apple.iTunes",
          name,
          type: "utf8" as const,
          value: ["0.5", "0.25"][i],
        })),
      );
      seed.setChapters([{ startTimeMs: 0, title: "ChapterMark" }], {
        mp4ChapterStyle: "both",
      });
      seed.save();
      const source = seed.getFileBuffer();
      seed.dispose();
      const count = async (edit: (file: AudioFile) => void) => {
        const file = await tl.open(source.slice());
        try {
          edit(file);
          file.save();
          const bytes = Buffer.from(file.getFileBuffer());
          return [
            file.getMP4FreeformItems().filter((i) => /^rating$/i.test(i.name))
              .length,
            bytes.toString("latin1").split("ChapterMark").length - 1,
            file.getChapters()[0]?.source,
          ];
        } finally {
          file.dispose();
        }
      };
      expect({
        ratings: await count((f) => f.setRatings(f.getRatings())),
        chapters: await count((f) => f.setChapters(f.getChapters())),
        newRating: await count((f) => f.setRating(0.75)),
        // A named style is a request to convert.
        nero: await count((f) =>
          f.setChapters(f.getChapters(), { mp4ChapterStyle: "nero" }),
        ),
      }).toStrictEqual({
        ratings: [2, 2, "quicktime"],
        chapters: [2, 2, "quicktime"],
        newRating: [1, 2, "quicktime"],
        nero: [2, 1, "nero"],
      });
    });

    it(`[${backend}] a second list of event times`, async () => {
      const list = (time: number) =>
        frame("ETCO", new Uint8Array([2, 3, 0, 0, 0, time]));
      const source = await mp3With({ id3v2: [title("T"), list(1), list(2)] });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source);
      try {
        file.setEventTimingCodes(file.getEventTimingCodes());
        const unchanged = file.getId3v2Frames("ETCO").length;
        file.setEventTimingCodes({
          events: [],
        });
        expect([unchanged, file.getId3v2Frames("ETCO").length]).toStrictEqual([
          2, 1,
        ]);
      } finally {
        file.dispose();
      }
    });
  }
});

// The promise itself (ADR-012), over every format and every get/set pair: a file
// whose values are written back as they were read saves as one nobody edited.
describe("writing back what was read saves the same bytes as no edit", () => {
  const DATA = "lib/taglib/tests/data";
  const SOURCES: Record<string, string> = {
    ...FIXTURE_PATH,
    aac: "tests/test-files/aac/empty1s.aac",
    aiff: "tests/test-files/aiff/kiss-snippet.aiff",
    spx: "tests/test-files/speex/kiss-snippet.spx",
    ape: `${DATA}/mac-399.ape`,
    mpc: `${DATA}/click.mpc`,
    dsf: `${DATA}/empty10ms.dsf`,
    dff: `${DATA}/empty10ms.dff`,
  };
  /** A getter, and the setter that takes what it returned. */
  const pair = <T>(
    get: (file: AudioFile) => T,
    set: (file: AudioFile, value: T) => void,
  ) => ({
    /** Whether there was something to write back. */
    writeBack: (file: AudioFile) => {
      const value = get(file);
      set(file, value);
      if (value === undefined || value === null) return false;
      return typeof value !== "object" || Object.keys(value).length > 0;
    },
  });
  const PAIRS: Record<string, { writeBack: (file: AudioFile) => boolean }> = {
    setProperties: pair(
      (f) => f.properties(),
      (f, value) => f.setProperties(value),
    ),
    setProperty: pair(
      (f) => f.properties(),
      (f, value) => {
        for (const [key, values] of Object.entries(value)) {
          if (values?.length === 1) f.setProperty(key, values[0]);
        }
      },
    ),
    applyTags: pair(readExtendedTag, mergeTagUpdates),
    tag: pair(
      (f) => ({ ...f.tag() }),
      (f, value) => {
        const tag = f.tag();
        tag.setTitle(value.title);
        tag.setArtist(value.artist);
        tag.setAlbum(value.album);
        tag.setComment(value.comment);
        tag.setGenre(value.genre);
        tag.setYear(value.year);
        tag.setDate(value.date ?? "");
        tag.setTrack(value.track);
      },
    ),
    setPictures: pair(
      (f) => f.getPictures(),
      (f, value) => f.setPictures(value),
    ),
    setRatings: pair(
      (f) => f.getRatings(),
      (f, value) => f.setRatings(value),
    ),
    setRating: pair(
      (f) => f.getRating(),
      (f, value) => {
        if (value !== undefined) f.setRating(value);
      },
    ),
    setLyrics: pair(
      (f) => f.getLyrics(),
      (f, value) => f.setLyrics(value),
    ),
    setChapters: pair(
      (f) => f.getChapters(),
      (f, value) => f.setChapters(value),
    ),
    setSynchronizedLyrics: pair(
      (f) => f.getSynchronizedLyrics(),
      (f, value) => f.setSynchronizedLyrics(value),
    ),
    setEventTimingCodes: pair(
      (f) => f.getEventTimingCodes(),
      (f, value) => f.setEventTimingCodes(value),
    ),
    setId3v2Frames: pair(
      (f) => f.getId3v2Frames(),
      (f, value) => {
        for (const id of new Set(value.map((each) => each.id))) {
          const same = value.filter((each) => each.id === id);
          f.setId3v2Frames(
            id,
            same.map(({ data }) => data),
          );
        }
      },
    ),
    setMP4FreeformItems: pair(
      (f) => f.getMP4FreeformItems(),
      (f, value) => f.setMP4FreeformItems(value),
    ),
    setMP4Item: pair(
      (f) => f.getMP4Item("----:com.apple.iTunes:TWO"),
      (f, value) => {
        if (value !== undefined)
          f.setMP4Item("----:com.apple.iTunes:TWO", value);
      },
    ),
    setBext: pair(
      (f) => f.getBext(),
      (f, value) => {
        if (value !== undefined) f.setBext(value);
      },
    ),
    setBextData: pair(
      (f) => f.getBextData(),
      (f, value) => f.setBextData(value ?? null),
    ),
    setIxml: pair(
      (f) => f.getIxml(),
      (f, value) => f.setIxml(value ?? null),
    ),
  };
  const png = (mark: string) => enc.encode(`\u0089PNG\r\n\u001a\n${mark}`);
  /** Something of each kind, in forms the typed reads narrow. */
  const SEEDS: ((file: AudioFile) => void)[] = [
    (f) =>
      f.setProperties({
        title: ["Title"],
        albumArtist: ["One", "Two"],
        trackNumber: ["03"],
        totalTracks: ["09"],
        discNumber: ["01/02"],
        date: ["1999-02-03"],
        YEAR: ["1998"],
        bpm: ["127.53"],
        comment: ["Comment"],
        barcode: ["123"],
        COMPILATION: ["TRUE"],
        CUSTOM: ["Own"],
        TWO: ["First", "Second"],
      }),
    (f) =>
      f.setPictures([
        {
          mimeType: "image/png",
          data: png("front"),
          type: "FrontCover",
          description: "Front",
        },
        { mimeType: "image/png", data: png("back"), type: "BackCover" },
      ]),
    (f) =>
      f.setRatings([
        { rating: 0.4, email: "me@x", counter: 57 },
        { rating: 0.8, email: "other@x" },
      ]),
    (f) => f.setLyrics([{ text: "Lyrics", language: "deu" }]),
    (f) =>
      f.setChapters([
        { startTimeMs: 0, endTimeMs: 400, title: "First" },
        { startTimeMs: 400, endTimeMs: 900, title: "Second" },
      ]),
    (f) =>
      f.setSynchronizedLyrics([
        { language: "eng", lines: [{ timeMs: 5, text: "Line" }] },
      ]),
    // Two lists of event times, of which a read shows the first.
    (f) =>
      f.setId3v2Frames("ETCO", [
        new Uint8Array([2, 3, 0, 0, 0, 1]),
        new Uint8Array([2, 3, 0, 0, 0, 2]),
      ]),
    (f) => {
      const bext = new Uint8Array(602);
      bext.set(enc.encode("Description"));
      // A UMID, which version 0 does not define.
      bext.fill(7, 348, 360);
      f.setBextData(bext);
    },
    (f) => f.setIxml("<BWFXML/>"),
  ];
  const supported = <T>(call: () => T): T | undefined => {
    try {
      return call();
    } catch (error) {
      if (isTagLibError(error, "UNSUPPORTED_OPERATION")) return undefined;
      throw error;
    }
  };
  for (const backend of BACKENDS) {
    const saved = async (
      source: Uint8Array,
      edit: (file: AudioFile) => boolean,
    ) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      try {
        const wrote = supported(() => edit(file)) ?? false;
        expect(file.save()).toBe(true);
        return { wrote, bytes: file.getFileBuffer() };
      } finally {
        file.dispose();
      }
    };
    const writtenBack = new Set<string>();
    for (const [format, path] of Object.entries(SOURCES)) {
      it(`[${backend}] ${format}`, async () => {
        const fixture = new Uint8Array(await readFile(path));
        const { bytes: source } = await saved(fixture, (f) => {
          for (const seed of SEEDS) supported(() => seed(f));
          return true;
        });
        const { bytes: plain } = await saved(source, () => true);
        const changed: string[] = [];
        for (const [name, { writeBack }] of Object.entries(PAIRS)) {
          const { wrote, bytes } = await saved(source, writeBack);
          if (wrote) writtenBack.add(name);
          if (!sameBytes(bytes, plain)) changed.push(name);
        }
        expect(changed).toStrictEqual([]);
      });
    }
    it(`[${backend}] each pair had something to write back`, () => {
      expect([...writtenBack].sort()).toStrictEqual(Object.keys(PAIRS).sort());
    });
  }
});

describe("an edit that differs little from what was read is made", () => {
  for (const backend of BACKENDS) {
    const picture = (type: number, mime: string, mark: string) =>
      cat(
        new Uint8Array([0]),
        enc.encode(`${mime}\0`),
        new Uint8Array([type, 0]),
        enc.encode(mark),
      );
    const open = async (...frames: Uint8Array[]) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      return tl.open(await mp3With({ id3v2: frames }));
    };

    it(`[${backend}] a picture's type or MIME type`, async () => {
      const front = picture(3, "image/jpg", "same");
      const file = await open(frame("APIC", front));
      try {
        const now = () => file.getPictures().map((p) => [p.type, p.mimeType]);
        file.setPictures(
          file.getPictures().map((p) => ({ ...p, mimeType: "image/jpeg" })),
        );
        const mime = now();
        file.setId3v2Frames("APIC", [picture(4, "image/jpeg", "same")]);
        expect([mime, now()]).toStrictEqual([
          [["FrontCover", "image/jpeg"]],
          [["BackCover", "image/jpeg"]],
        ]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a total of another track number is not this track's`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const read = async (...ape: Uint8Array[]) => {
        const file = await tl.open(
          await mp3With({
            id3v2: [textFrame("TRCK", "3"), textFrame("TPOS", "1")],
            ape,
          }),
        );
        try {
          const { trackNumber, totalTracks, discNumber, totalDiscs } =
            file.properties();
          return [trackNumber, totalTracks, discNumber, totalDiscs];
        } finally {
          file.dispose();
        }
      };
      // taglib-mfmy.49.9: a total is shown only beside the number it belongs
      // to, also when it is stored on its own.
      expect({
        inNumber: await read(apeText("Track", "7/98")),
        sameNumber: await read(apeText("Track", "03/98")),
        apart: await read(apeText("Track", "7"), apeText("TRACKTOTAL", "98")),
        apartSame: await read(
          apeText("Track", "03"),
          apeText("TRACKTOTAL", "98"),
        ),
        noNumber: await read(apeText("TRACKTOTAL", "98")),
        // A number of 0 states none, as "0/98" does.
        zeroNumber: await read(
          apeText("Track", "0"),
          apeText("TRACKTOTAL", "98"),
        ),
        disc: await read(apeText("Disc", "2"), apeText("DISCTOTAL", "3")),
        discSame: await read(apeText("Disc", "1"), apeText("DISCTOTAL", "3")),
      }).toStrictEqual({
        inNumber: [["3"], undefined, ["1"], undefined],
        sameNumber: [["3"], ["98"], ["1"], undefined],
        apart: [["3"], undefined, ["1"], undefined],
        apartSame: [["3"], ["98"], ["1"], undefined],
        noNumber: [["3"], ["98"], ["1"], undefined],
        zeroNumber: [["3"], ["98"], ["1"], undefined],
        disc: [["3"], undefined, ["1"], undefined],
        discSame: [["3"], undefined, ["1"], ["3"]],
      });
    });

    it(`[${backend}] a new total of a later value is an edit`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const { mp3, flac, wma } = FIXTURE_PATH;
      for (const path of [mp3, flac, wma]) {
        const file = await tl.open(new Uint8Array(await readFile(path)));
        const states = [];
        for (const pairs of [
          ["3/12", "4/12"],
          ["3/12", "4/13"],
          ["3/12", "5/13"],
          ["3/12", "5/12"],
        ]) {
          file.setProperties({ trackNumber: pairs, discNumber: pairs });
          file.save();
          const { trackNumber, discNumber } = file.properties();
          states.push([trackNumber, discNumber]);
        }
        file.dispose();
        expect(states, path).toStrictEqual(
          ["4/12", "4/13", "5/13", "5/12"].map((second) => [
            ["3/12", second],
            ["3/12", second],
          ]),
        );
      }
    });

    it(`[${backend}] a total that a number did not show is an edit`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const { mp3, flac, wma, wv, mka, wav } = FIXTURE_PATH;
      const cases = [
        [
          ["3/12", "4"],
          ["3/12", "4/12"],
        ],
        [
          ["3", "4/12"],
          ["3/12", "4/12"],
        ],
        [
          ["3/12", "4"],
          ["3", "4/12"],
        ],
        [
          ["1/12", "2/12", "3"],
          ["1/12", "2/12", "3/12"],
        ],
      ];
      // A number of 0 is an entry too: to drop or move it is an edit.
      cases.push(
        [["0/0", "4/9"], ["4"]],
        [["2/9", "0"], ["2/9"]],
        [
          ["0", "3/9"],
          ["3/9", "0"],
        ],
      );
      for (const path of [mp3, flac, wma, wv, mka, wav]) {
        const source = new Uint8Array(await readFile(path));
        for (const [held, edited] of cases) {
          const file = await tl.open(source.slice());
          file.setProperties({ trackNumber: held, discNumber: held });
          file.save();
          const before = file.properties();
          file.setProperties({ trackNumber: edited, discNumber: edited });
          file.save();
          const { trackNumber, discNumber } = file.properties();
          file.dispose();
          expect(
            [before.trackNumber, trackNumber, discNumber],
            `${path} ${held.join()}`,
          ).toStrictEqual([held, edited, edited]);
        }
      }
    });

    it(`[${backend}] ID3v1 gets the year that the date names, or none`, async () => {
      // One rule in two languages: parseYear() and date_year() in
      // src/capi/taglib_property_spellings.h.
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dates = [
        "1975",
        "1975-10-31",
        "19751031",
        " 1975 ",
        "199",
        "199 ",
        "19",
        "199?",
        "19xx",
        "1 99",
        "c1999",
        "+199",
        "\u00a01975",
        "\ufeff1975",
        "\v1975\u3000",
        "199\u2003",
        "0",
        "?",
      ];
      const v1Year = (bytes: Uint8Array) =>
        decLatin1.decode(bytes.slice(-35, -31)).replace(/\0+$/, "");
      const rows = [];
      for (const date of dates) {
        const edited = await tl.open(
          await mp3With({
            id3v2: [textFrame("TDRC", "2001")],
            id3v1: { title: "T", year: "2001" },
          }),
        );
        edited.setProperty("date", date);
        edited.save();
        const added = await tl.open(
          await mp3With({ id3v2: [textFrame("TDRC", date)] }),
        );
        added.setProperty("title", "T");
        added.save({ id3v1: "write" });
        rows.push([
          date,
          v1Year(edited.getFileBuffer()),
          v1Year(added.getFileBuffer()),
        ]);
        edited.dispose();
        added.dispose();
      }
      expect(rows).toStrictEqual(
        dates.map((date) => {
          const year = String(parseYear(date) || "");
          return [date, year, year];
        }),
      );
      // A year behind any white space counts, as for every other number.
      expect(
        ["\u00a01975", "\ufeff1975", "\v1975\u3000", "199\u2003"].map(
          parseYear,
        ),
      ).toStrictEqual([1975, 1975, 1975, 199]);
    });

    it(`[${backend}] numbers and totals written back as read change nothing`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      for (const [numbers, totals] of [
        [
          ["3/012", "4", "4/13"],
          ["0", " 12", " 12"],
        ],
        [["3/12"], ["abc"]],
        [["3/12", "4"], ["0"]],
        [["3"], ["0", "12"]],
        [["3/12"], ["", "13"]],
      ]) {
        const source = patchFlacComments(
          flac,
          [
            ...numbers.map((n) => ["TRACKNUMBER", n] as [string, string]),
            ...totals.map((t) => ["TRACKTOTAL", t] as [string, string]),
          ],
          ["TRACKNUMBER", "TRACKTOTAL", "TOTALTRACKS"],
        );
        for (const keys of [
          ["trackNumber"],
          ["totalTracks"],
          ["trackNumber", "totalTracks"],
          ["totalTracks", "trackNumber"],
        ]) {
          const file = await tl.open(source.slice());
          const read = file.properties();
          file.setProperties(
            Object.fromEntries(keys.map((key) => [key, read[key]])),
          );
          file.save();
          const saved = file.getFileBuffer();
          file.dispose();
          expect(
            Buffer.compare(saved, source),
            JSON.stringify([numbers, totals, keys]),
          ).toBe(0);
        }
      }
    });

    it(`[${backend}] a later number shows its own total, not the total field`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["TRACKNUMBER", "3/12"],
          ["TRACKNUMBER", "4/13"],
          ["TRACKTOTAL", "12"],
        ],
        ["TRACKNUMBER", "TRACKTOTAL"],
      );
      const file = await tl.open(source.slice());
      file.setProperties({ trackNumber: ["3/12", "4/12"] });
      file.save();
      const { trackNumber } = file.properties();
      file.dispose();
      expect(trackNumber).toStrictEqual(["3/12", "4/12"]);
    });

    it(`[${backend}] a pair given as "n/t" reaches every tag as one value`, async () => {
      // taglib-mfmy.49.8, ruling (b): with either half new, each tag that holds
      // a number takes both. A bare number keeps each tag's own total.
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const frames = [textFrame("TRCK", "5/14"), textFrame("TPOS", "2/9")];
      const flac = cat(
        id3v2Tag(frames),
        patchFlacComments(
          new Uint8Array(await readFile(FIXTURE_PATH.flac)),
          [
            ["TRACKNUMBER", "3/12"],
            ["DISCNUMBER", "1/2"],
          ],
          ["TRACKNUMBER", "TRACKTOTAL", "DISCNUMBER", "DISCTOTAL"],
        ),
      );
      const mp3 = await mp3With({
        id3v2: [textFrame("TRCK", "3/12"), textFrame("TPOS", "1/2")],
        ape: [apeText("Track", "5/14"), apeText("Disc", "2/9")],
        id3v1: { title: "T", track: 5 },
      });
      /** What a read shows, then what the other tags hold. */
      const about = async (
        source: Uint8Array,
        edit: (f: AudioFile) => void,
      ) => {
        const file = await tl.open(source.slice());
        edit(file);
        file.save();
        const bytes = file.getFileBuffer().slice();
        file.dispose();
        const saved = await tl.open(bytes);
        const shown = ["trackNumber", "discNumber"].map((key) =>
          saved.getProperty(key),
        );
        const texts = decLatin1.decode(bytes);
        const inApe = (key: string) =>
          new RegExp(`${key}\\0(\\d+/\\d+)`, "i").exec(texts)?.[1];
        const others =
          source === mp3
            ? [inApe("track"), inApe("disc"), String(bytes.at(-2))]
            : ["TRCK", "TPOS"].map((id) => frameTexts(saved, id).slice(1));
        saved.dispose();
        return [...shown, ...others].join(" ");
      };
      const pair = (track: string, disc: string) => (file: AudioFile) =>
        file.setProperties({
          title: ["New"],
          trackNumber: [track],
          discNumber: [disc],
        });
      const results = [];
      for (const edit of [
        pair("4/12", "2/2"),
        pair("3/13", "1/3"),
        pair("4/13", "2/3"),
        pair("3/12", "1/2"),
        pair("4", "7"),
        (file: AudioFile) => file.tag().setTrack(4),
      ]) {
        results.push([await about(flac, edit), await about(mp3, edit)]);
      }
      expect(results).toStrictEqual([
        ["4/12 2/2 4/12 2/2", "4/12 2/2 4/12 2/2 4"],
        ["3/13 1/3 3/13 1/3", "3/13 1/3 3/13 1/3 3"],
        ["4/13 2/3 4/13 2/3", "4/13 2/3 4/13 2/3 4"],
        ["3/12 1/2 5/14 2/9", "3/12 1/2 5/14 2/9 5"],
        ["4/12 7/2 4/14 7/9", "4/12 7/2 4/14 7/9 4"],
        ["4/12 1/2 4/14 2/9", "4/12 1/2 4/14 2/9 4"],
      ]);
    });

    it(`[${backend}] a pair with the total a tag has keeps that tag's form`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["TRACKNUMBER", "3"],
          ["TRACKTOTAL", "12"],
        ],
        ["TRACKNUMBER", "TRACKTOTAL"],
      );
      const results = [];
      for (const pair of ["4/12", "4/13", "0/12"]) {
        const file = await tl.open(source.slice());
        file.setProperty("trackNumber", pair);
        file.save();
        const saved = await tl.open(file.getFileBuffer());
        file.dispose();
        const { trackNumber, totalTracks } = saved.properties();
        results.push([trackNumber, totalTracks]);
        saved.dispose();
      }
      expect(results).toStrictEqual([
        [["4"], ["12"]],
        [["4/13"], undefined],
        [undefined, ["12"]],
      ]);
    });

    it(`[${backend}] a tag that states two totals keeps the one it shows`, async () => {
      // taglib-mfmy.49.3, ruling (c): the total shown is the one an edit keeps.
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const total = (key: string, value: string) =>
        textFrame("TXXX", `${key}\u0000${value}`);
      const sources = {
        mp3: await mp3With({
          id3v2: [
            textFrame("TRCK", "3/12"),
            total("TOTALTRACKS", "14"),
            textFrame("TPOS", "1/2"),
            total("DISCTOTAL", "5"),
          ],
        }),
        flac: patchFlacComments(
          new Uint8Array(await readFile(FIXTURE_PATH.flac)),
          [
            ["TRACKNUMBER", "3/12"],
            ["TOTALTRACKS", "14"],
            ["DISCNUMBER", "1/2"],
            ["DISCTOTAL", "5"],
          ],
          ["TRACKNUMBER", "TRACKTOTAL", "DISCNUMBER", "DISCTOTAL"],
        ),
      };
      const edits: Record<string, (file: AudioFile) => void> = {
        track: (file) => file.tag().setTrack(4),
        total: (file) => file.setProperties({ totalTracks: ["12"] }),
        disc: (file) => file.setProperties({ discNumber: ["3"] }),
        // The stored "3/12" written back as read.
        same: (file) => file.tag().setTrack(3),
      };
      const results: Record<string, unknown> = {};
      for (const [format, source] of Object.entries(sources)) {
        for (const [name, edit] of Object.entries(edits)) {
          const file = await tl.open(source.slice());
          try {
            edit(file);
            file.save();
            const saved = await tl.open(file.getFileBuffer());
            const p = saved.properties();
            const { track, totalTracks, discNumber, totalDiscs } =
              readExtendedTag(saved);
            saved.dispose();
            results[`${format} ${name}`] = {
              unchanged: Buffer.from(file.getFileBuffer()).equals(source),
              shown: [track, totalTracks, discNumber, totalDiscs],
              stored: [
                p.trackNumber,
                p.totalTracks,
                p.discNumber,
                p.totalDiscs,
              ],
            };
          } finally {
            file.dispose();
          }
        }
      }
      expect(results).toStrictEqual({
        "mp3 track": {
          unchanged: false,
          shown: [4, 14, 1, 5],
          stored: [["4/14"], undefined, ["1/2"], ["5"]],
        },
        "mp3 total": {
          unchanged: false,
          shown: [3, 12, 1, 5],
          stored: [["3/12"], undefined, ["1/2"], ["5"]],
        },
        "mp3 disc": {
          unchanged: false,
          shown: [3, 14, 3, 5],
          stored: [["3/12"], ["14"], ["3/5"], undefined],
        },
        "mp3 same": {
          unchanged: true,
          shown: [3, 14, 1, 5],
          stored: [["3/12"], ["14"], ["1/2"], ["5"]],
        },
        "flac track": {
          unchanged: false,
          shown: [4, 14, 1, 5],
          stored: [["4/14"], ["14"], ["1/2"], ["5"]],
        },
        "flac total": {
          unchanged: false,
          shown: [3, 12, 1, 5],
          stored: [["3/12"], ["12"], ["1/2"], ["5"]],
        },
        "flac disc": {
          unchanged: false,
          shown: [3, 14, 3, 5],
          stored: [["3/12"], ["14"], ["3/5"], ["5"]],
        },
        "flac same": {
          unchanged: true,
          shown: [3, 14, 1, 5],
          stored: [["3/12"], ["14"], ["1/2"], ["5"]],
        },
      });
    });

    it(`[${backend}] the total a tag shows is the one its edits keep`, async () => {
      // taglib-mfmy.49.3: what a read shows decides, in WMA as well, also for
      // a total that is not a number and a number that states none ("3/0").
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const wma = async () => {
        const file = await tl.open(
          new Uint8Array(await readFile(FIXTURE_PATH.wma)),
        );
        try {
          // TagLib-Wasm stores no contradiction; seed one under a stand-in name.
          file.setProperties({
            trackNumber: ["3/12"],
            TRACKTOTAX: ["14"],
            discNumber: [],
            totalDiscs: [],
          });
          file.save();
          const bytes = file.getFileBuffer().slice();
          const from = Buffer.from("TRACKTOTAX", "utf16le");
          const at = Buffer.from(bytes).indexOf(from);
          expect(at).toBeGreaterThan(0);
          bytes.set(Buffer.from("TRACKTOTAL", "utf16le"), at);
          return bytes;
        } finally {
          file.dispose();
        }
      };
      const mp3 = (...frames: Uint8Array[]) =>
        mp3With({ id3v2: [textFrame("TRCK", "3/12"), ...frames] });
      const plainFlac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const flac = (number: string, total: string) =>
        patchFlacComments(
          plainFlac.slice(),
          total === ""
            ? [["TRACKNUMBER", number]]
            : [
                ["TRACKNUMBER", number],
                ["TOTALTRACKS", total],
              ],
          ["TRACKNUMBER", "TRACKTOTAL", "DISCNUMBER", "DISCTOTAL"],
        );
      const besideApe = (...frames: Uint8Array[]) =>
        mp3With({ id3v2: frames, ape: [apeText("Track", "3/12")] });
      const cases: [string, Uint8Array, (file: AudioFile) => void][] = [
        // A total of 0 is not set, as TagLib reads a track of 0: another
        // tag's total for the same track shows.
        [
          "mp3 none beside another tag's total",
          await besideApe(textFrame("TRCK", "3/0")),
          (file) => file.tag().setTrack(5),
        ],
        [
          "mp3 a total of 0 beside the number's",
          await mp3(textFrame("TXXX", "TOTALTRACKS\u00000")),
          (file) => file.tag().setTrack(5),
        ],
        [
          "mp3 a total of 0 beside another tag's",
          await besideApe(
            textFrame("TRCK", "3"),
            textFrame("TXXX", "TOTALTRACKS\u00000"),
          ),
          (file) => file.tag().setTrack(5),
        ],
        ["wma track", await wma(), (file) => file.tag().setTrack(4)],
        [
          "wma total",
          await wma(),
          (file) => file.setProperties({ totalTracks: ["12"] }),
        ],
        [
          "wma pair",
          await wma(),
          (file) => file.setProperties({ trackNumber: ["4/14"] }),
        ],
        ["wma same", await wma(), (file) => file.tag().setTrack(3)],
        [
          "mp3 not a number",
          await mp3(textFrame("TXXX", "TOTALTRACKS\u0000abc")),
          (file) => file.tag().setTrack(4),
        ],
        [
          "flac not a number",
          flac("3/12", "abc"),
          (file) => file.tag().setTrack(4),
        ],
        [
          "flac none in the number",
          flac("3/0", "14"),
          (file) => file.tag().setTrack(4),
        ],
        [
          "mp3 a 0 before another spelling",
          await mp3(
            textFrame("TXXX", "TRACKTOTAL\u00000"),
            textFrame("TXXX", "TOTALTRACKS\u000013"),
          ),
          (file) => file.tag().setTrack(4),
        ],
        [
          "mp3 a total after a no-break space",
          await mp3With({
            id3v2: [
              textFrame("TRCK", "3"),
              textFrame("TXXX", "TRACKTOTAL\u0000\u00a05"),
            ],
          }),
          (file) => file.tag().setTrack(4),
        ],
        [
          "mp3 a total that is no number",
          await mp3With({
            id3v2: [
              textFrame("TRCK", "3"),
              textFrame("TXXX", "TRACKTOTAL\u0000abc"),
            ],
          }),
          (file) => file.tag().setTrack(4),
        ],
        [
          "flac none beside a total that is no number",
          flac("3/0", "abc"),
          (file) => file.tag().setTrack(4),
        ],
        [
          "mp3 an empty spelling before another",
          await mp3With({
            id3v2: [
              textFrame("TRCK", "3"),
              textFrame("TXXX", "TRACKTOTAL\u0000"),
              textFrame("TXXX", "TOTALTRACKS\u000014"),
            ],
          }),
          (file) => file.tag().setTrack(4),
        ],
        [
          "mp3 a 0 in a first tag beside a second tag's totals",
          cat(
            id3v2Tag([
              textFrame("TIT2", "T"),
              textFrame("TXXX", "TRACKTOTAL\u00000"),
            ]),
            await mp3With({
              id3v2: [
                textFrame("TRCK", "3"),
                textFrame("TXXX", "TRACKTOTAL\u000012"),
                textFrame("TXXX", "TOTALTRACKS\u000014"),
              ],
            }),
          ),
          (file) => file.tag().setTrack(9),
        ],
        // "+0" is 0 as the typed read takes it (parseLeadingInt).
        [
          "flac a total of +0",
          flac("3/12", "+0"),
          (file) => file.tag().setTrack(4),
        ],
        [
          "flac none, and no total of its own",
          flac("3/0", ""),
          (file) => file.tag().setTrack(4),
        ],
      ];
      const results: Record<string, unknown> = {};
      for (const [name, source, edit] of cases) {
        const file = await tl.open(source.slice());
        try {
          const before = readExtendedTag(file).totalTracks;
          edit(file);
          file.save();
          const saved = await tl.open(file.getFileBuffer());
          const { trackNumber, totalTracks } = saved.properties();
          const { track, totalTracks: shown } = readExtendedTag(saved);
          saved.dispose();
          results[name] = {
            unchanged: Buffer.from(file.getFileBuffer()).equals(source),
            shown: [before, track, shown],
            stored: [trackNumber, totalTracks],
          };
        } finally {
          file.dispose();
        }
      }
      expect(results).toStrictEqual({
        "wma track": {
          unchanged: false,
          shown: [14, 4, 14],
          stored: [["4/14"], ["14"]],
        },
        "wma total": {
          unchanged: false,
          shown: [14, 3, 12],
          stored: [["3/12"], ["12"]],
        },
        "wma pair": {
          unchanged: false,
          shown: [14, 4, 14],
          stored: [["4/14"], ["14"]],
        },
        "wma same": {
          unchanged: true,
          shown: [14, 3, 14],
          stored: [["3/12"], ["14"]],
        },
        "mp3 not a number": {
          unchanged: false,
          shown: [12, 4, 12],
          stored: [["4/12"], undefined],
        },
        "flac not a number": {
          unchanged: false,
          shown: [12, 4, 12],
          stored: [["4/12"], ["abc"]],
        },
        "mp3 a 0 before another spelling": {
          unchanged: false,
          shown: [13, 4, 13],
          stored: [["4/13"], undefined],
        },
        "mp3 a total after a no-break space": {
          unchanged: false,
          shown: [5, 4, 5],
          stored: [["4/\u00a05"], undefined],
        },
        "mp3 a total that is no number": {
          unchanged: false,
          shown: [undefined, 4, undefined],
          stored: [["4/abc"], undefined],
        },
        "flac a total of +0": {
          unchanged: false,
          shown: [12, 4, 12],
          stored: [["4/12"], undefined],
        },
        "flac none, and no total of its own": {
          unchanged: false,
          shown: [undefined, 4, undefined],
          stored: [["4"], undefined],
        },
        "mp3 none beside another tag's total": {
          unchanged: false,
          shown: [12, 5, 12],
          stored: [["5"], ["12"]],
        },
        "mp3 a total of 0 beside the number's": {
          unchanged: false,
          shown: [12, 5, 12],
          stored: [["5/12"], undefined],
        },
        "mp3 a total of 0 beside another tag's": {
          unchanged: false,
          shown: [12, 5, 12],
          stored: [["5"], ["12"]],
        },
        "flac none in the number": {
          unchanged: false,
          shown: [14, 4, 14],
          stored: [["4"], ["14"]],
        },
        "flac none beside a total that is no number": {
          unchanged: false,
          shown: [undefined, 4, undefined],
          stored: [["4"], ["abc"]],
        },
        "mp3 an empty spelling before another": {
          unchanged: false,
          shown: [14, 4, 14],
          stored: [["4/14"], undefined],
        },
        // The tags fold into one, which holds the total the read showed
        // (taglib-mfmy.85).
        "mp3 a 0 in a first tag beside a second tag's totals": {
          unchanged: false,
          shown: [12, 9, 12],
          stored: [["9/12"], undefined],
        },
      });
    });

    it(`[${backend}] a Matroska tag of 127 bytes keeps the one after it`, async () => {
      // taglib-mfmy.83: TagLib 2.3.2 wrote a size of 0x7F as 0xFF, "unknown
      // size", so the album's Tag was read as part of the track's.
      const tl = await TagLib.initialize({ forceWasmType: backend });
      let bytes = new Uint8Array(await readFile(FIXTURE_PATH.mkv));
      for (const edit of [
        (file: AudioFile) =>
          file.setProperties({ title: ["T"], artist: ["A"] }),
        (file: AudioFile) => file.setProperties({ trackNumber: ["3/12"] }),
        (file: AudioFile) => file.setProperty("totalTracks", ""),
      ]) {
        const file = await tl.open(bytes);
        try {
          edit(file);
          file.save();
          bytes = file.getFileBuffer().slice();
        } finally {
          file.dispose();
        }
      }
      const file = await tl.open(bytes);
      try {
        const { album, title, trackNumber } = file.properties();
        expect({ album, title, trackNumber }).toStrictEqual({
          album: ["Parade"],
          title: ["T"],
          trackNumber: ["3"],
        });
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] clearTags() takes a total of 0 that a read leaves out`, async () => {
      const source = patchFlacComments(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
        [
          ["TRACKNUMBER", "3/12"],
          ["TRACKTOTAL", "0"],
        ],
        ["TRACKNUMBER", "TRACKTOTAL", "DISCNUMBER", "DISCTOTAL"],
      );
      setBufferMode(backend === "emscripten");
      const cleared = await clearTags(source).finally(() =>
        setBufferMode(false),
      );
      expect(containsBytes(cleared, enc.encode("TRACKTOTAL"))).toStrictEqual(
        false,
      );
    });

    it(`[${backend}] clearTags() takes a total that belongs to another number`, async () => {
      // taglib-mfmy.49.9: not shown, but stored, so cleared.
      const source = await mp3With({
        id3v2: [textFrame("TRCK", "3")],
        ape: [apeText("Track", "7"), apeText("TRACKTOTAL", "98")],
      });
      setBufferMode(backend === "emscripten");
      const cleared = await clearTags(source).finally(() =>
        setBufferMode(false),
      );
      expect(containsBytes(cleared, enc.encode("TRACKTOTAL"))).toStrictEqual(
        false,
      );
    });

    it(`[${backend}] lyrics written back are in the format's own tag`, async () => {
      const source = await flacWithPrependedId3([lyricsFrame("Only here")]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source);
      try {
        file.setLyrics(file.getLyrics());
        file.stripId3Tags({ v2: true });
        expect(file.getLyrics().map(({ text }) => text)).toStrictEqual([
          "Only here",
        ]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] text that cannot be read is not cleared by writing back its absence`, async () => {
      // UTF-16 with half of a surrogate pair reads as "".
      const broken = frame(
        "TIT2",
        new Uint8Array([1, 0xff, 0xfe, 0, 0xd8, 0x41, 0]),
      );
      const file = await open(broken, textFrame("TPE1", "A"));
      try {
        file.setProperties({ ...file.properties(), album: ["New"] });
        file.save();
        expect(
          containsBytes(
            file.getFileBuffer(),
            new Uint8Array([0xff, 0xfe, 0, 0xd8, 0x41, 0]),
          ),
        ).toBe(true);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a name that cannot be read is left out, and stays`, async () => {
      // TXXX in UTF-16 whose description is half of a surrogate pair.
      const broken = frame(
        "TXXX",
        new Uint8Array([
          1, 0xff, 0xfe, 0, 0xd8, 0, 0, 0xff, 0xfe, 0x41, 0, 0x42, 0,
        ]),
      );
      const file = await open(broken, textFrame("TPE1", "A"));
      try {
        const read = file.properties();
        file.setProperties({ ...read, album: ["New"] });
        expect([read, file.getId3v2Frames("TXXX").length]).toStrictEqual([
          { artist: ["A"] },
          1,
        ]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] lyrics beside others in an ID3v2 tag`, async () => {
      const source = await flacWithPrependedId3([lyricsFrame("Other lyrics")]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source);
      try {
        file.setId3v2Frames("USLT", []);
        file.setLyrics([{ text: "Own lyrics" }]);
        file.setId3v2Frames("USLT", [enc.encode("\u0003eng\0Other lyrics")]);
        const shown = file.getLyrics().map(({ text }) => text);
        file.setLyrics(file.getLyrics());
        const [other] = file.getId3v2Frames("USLT");
        expect([
          shown,
          containsBytes(other.data, enc.encode("Other lyrics")),
        ]).toStrictEqual([["Own lyrics"], true]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] chapters in another order than they were read`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(
          await readFile("tests/test-files/mp4/chapters-both.m4a"),
        ),
      );
      try {
        file.save();
        const plain = file.getFileBuffer();
        file.setChapters(file.getChapters().reverse());
        file.save();
        expect(sameBytes(file.getFileBuffer(), plain)).toBe(true);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] chapters without the structure they were read from`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(
          await readFile("tests/test-files/mp4/chapters-both.m4a"),
        ),
      );
      try {
        file.save();
        const plain = file.getFileBuffer();
        file.setChapters(
          file
            .getChapters()
            .map(({ startTimeMs, title = "" }) => ({ startTimeMs, title })),
        );
        file.save();
        expect(sameBytes(file.getFileBuffer(), plain)).toBe(true);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] an APEv2 cover copied into ID3v2 keeps a MIME type`, async () => {
      const cover = apeText("Cover Art (Front)", "c.png\0ApeArt");
      cover[4] = 2;
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        await mp3With({ id3v2: [textFrame("TIT2", "T")], ape: [cover] }),
      );
      try {
        // A second front cover: ID3v2 takes the shown APEv2 one first
        // (taglib-mfmy.49.1).
        file.addPicture({
          mimeType: "image/png",
          data: enc.encode("New"),
          type: "FrontCover",
        });
        expect(file.getId3v2Frames("APIC").length, "both covers in ID3v2").toBe(
          2,
        );
        expect(file.getPictures().map((p) => p.mimeType)).toStrictEqual([
          "application/octet-stream",
          "image/png",
        ]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a typed value beside its unchanged companions`, async () => {
      const file = await open(
        textFrame("TRCK", "03/09"),
        textFrame("TDRC", "1999-02-03"),
        textFrame("TBPM", "127.53"),
      );
      try {
        mergeTagUpdates(file, {
          ...readExtendedTag(file),
          track: 4,
          year: 2001,
        });
        expect(file.properties()).toStrictEqual({
          bpm: ["127.53"],
          date: ["2001"],
          trackNumber: ["4/09"],
        });
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a filled name beside an empty standard one is shown and kept`, async () => {
      // AIFF has no other tag, which takes another path through the read.
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(
          await readFile("tests/test-files/aiff/kiss-snippet.aiff"),
        ),
      );
      try {
        file.setProperty("albumArtist", "");
        file.setId3v2Frames("TXXX", [
          enc.encode("\u0003ALBUMARTIST\0"),
          enc.encode("\u0003ALBUM ARTIST\0Real"),
        ]);
        const before = file.properties();
        file.setProperties({ ...before, title: ["New"] });
        expect([before.albumArtist, file.properties()]).toStrictEqual([
          ["Real"],
          { ...before, title: ["New"] },
        ]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a number brings its total along from another tag`, async () => {
      const source = await flacWithPrependedId3([textFrame("TRCK", "3/12")]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source);
      try {
        file.setProperties({ trackNumber: [], totalTracks: [] });
        file.setId3v2Frames("TRCK", [enc.encode("\u00033/12")]);
        file.tag().setTrack(4);
        file.stripId3Tags({ v2: true });
        const { trackNumber, totalTracks } = file.properties();
        expect([trackNumber, totalTracks]).toStrictEqual([["4"], ["12"]]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] a total in another tag's number stays shown beside a new number`, async () => {
      const source = await flacWithPrependedId3([textFrame("TRCK", "3/14")]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source);
      try {
        const now = () => {
          const { trackNumber, totalTracks } = file.properties();
          return [trackNumber, totalTracks];
        };
        file.setId3v2Frames("TRCK", []);
        file.setProperties({ trackNumber: ["3"], totalTracks: [] });
        file.setId3v2Frames("TRCK", [enc.encode("\u00033/14")]);
        const before = now();
        file.tag().setTrack(9);
        expect([before, now()]).toStrictEqual([
          [["3"], ["14"]],
          [["9"], ["14"]],
        ]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] unchanged Matroska attachments keep their names beside a new one`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mka)),
      );
      const add = (mark: string) =>
        file.setPictures([
          ...file.getPictures(),
          {
            mimeType: "image/png",
            data: enc.encode(`\u0089PNG${mark}`),
            type: "FrontCover",
          },
        ]);
      try {
        add("one");
        file.save();
        const named = file.getFileBuffer();
        const at = decLatin1.decode(named).indexOf("attachment.png");
        expect(at).toBeGreaterThan(0);
        named.set(enc.encode("land_cover.png"), at);
        const again = await tl.open(named);
        try {
          again.setPictures([
            ...again.getPictures(),
            {
              mimeType: "image/png",
              data: enc.encode("\u0089PNGtwo"),
              type: "BackCover",
            },
          ]);
          again.save();
          expect([
            containsBytes(again.getFileBuffer(), enc.encode("land_cover.png")),
            again.getPictures().length,
          ]).toStrictEqual([true, 2]);
        } finally {
          again.dispose();
        }
      } finally {
        file.dispose();
      }
    });
  }
});

/** The raw call of each kind of edit, for both bindings. */
const RAW_EDITS = {
  pictures: ["tl_live_set_pictures", "setPictures"],
  properties: ["tl_live_set_properties", "setProperties"],
  ratings: ["tl_live_apply_write", "setRatings"],
} as const;

describe("an edit that breaks off", () => {
  const OUT_OF_MEMORY = -3;

  /** Run `run` where the raw call `edit` runs out of memory. */
  function withoutMemory(
    taglib: TagLib,
    edit: keyof typeof RAW_EDITS,
    run: () => void,
  ): void {
    const { module } = taglib as unknown as { module: TagLibModule };
    const [wasiName, embindName] = RAW_EDITS[edit];
    const handle = module.createFileHandle() as unknown as {
      state?: { wasi: Record<string, unknown> };
      destroy(): void;
    };
    const wasi = handle.state?.wasi;
    const target = wasi ?? (Object.getPrototypeOf(handle) as typeof wasi);
    if (target === undefined) throw new Error("no binding");
    const name = wasi === undefined ? embindName : wasiName;
    const { [name]: real, tl_get_last_error_code: code } = target;
    target[name] = () => {
      if (wasi !== undefined) return edit === "properties" ? 0 : -1;
      throw Object.assign(new Error(""), { nativeCode: OUT_OF_MEMORY });
    };
    if (wasi !== undefined) wasi.tl_get_last_error_code = () => OUT_OF_MEMORY;
    try {
      run();
    } finally {
      target[name] = real;
      if (wasi !== undefined) wasi.tl_get_last_error_code = code;
      handle.destroy();
    }
  }

  for (const backend of ["wasi", "emscripten"] as const) {
    it(`[${backend}] cannot be saved, for it may be half done`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const seed = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const edits: Record<keyof typeof RAW_EDITS, (file: AudioFile) => void> = {
        pictures: (file) =>
          file.setPictures([
            {
              mimeType: "image/png",
              data: new Uint8Array(9),
              type: "FrontCover",
            },
          ]),
        properties: (file) => file.setProperties({ title: ["New"] }),
        ratings: (file) => file.setRating(1),
      };
      for (const kind of ["pictures", "properties", "ratings"] as const) {
        using file = await taglib.open(seed.slice());
        withoutMemory(taglib, kind, () => {
          expectThrows(() => edits[kind](file), "OUT_OF_MEMORY");
        });
        expect(file.isValid(), kind).toBe(false);
        expectThrows(() => file.save(), "HANDLE_INVALIDATED");
      }
    });

    it(`[${backend}] is not one that was refused`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      using file = await taglib.open("lib/taglib/tests/data/test.mod");
      expectThrows(
        () => file.setProperties({ artist: ["A"] }, { strict: true }),
        "PROPERTY_NOT_STORED",
      );
      expectThrows(() => file.setRating(Number.NaN), "INVALID_ARGUMENT");
      expect(file.isValid()).toBe(true);
    });
  }
});
