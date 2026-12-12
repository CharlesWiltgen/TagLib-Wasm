/**
 * Write-intent Task 8: the public save path is a DELTA on both backends — the
 * caller's changed keys, applied to every tag that owns them, and nothing else.
 *
 * Scenarios are physical: a title-only write must leave the APEv2, ID3v1,
 * RIFF INFO and embedded-ID3 payloads byte-for-byte as the fixture built them,
 * a typed clear must reach every owning tag (including FLAC's embedded ID3v2
 * and a secondary APEv2), and a pending raw ID3v2 frame must outrank a typed
 * write to the same physical frame ID.
 *
 * Every case runs on both backends. Cases that already pass at the Task 8 base
 * commit are labelled "Baseline": they guard a behavior the delta cutover must
 * preserve and cannot fail for a defect the cutover introduces. The rest are
 * RED at the base commit (see the Task 8 report).
 *
 * Fixtures carry distinct values per tag so a full-snapshot rewrite is visible:
 * MPEG seeds hold different ID3v2 / APEv2 / ID3v1 payloads, and the WAV seed's
 * RIFF INFO artist is patched away from the ID3v2 artist.
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TagLib } from "../src/taglib.ts";
import {
  applyTagsToFile,
  clearTags,
  writeTagsBatch,
} from "../src/simple/index.ts";
import { useSimpleBackend } from "./simple-backend.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const decLatin1 = new TextDecoder("latin1");
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

// --- fixture builders -------------------------------------------------------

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

function le32(value: number): Uint8Array {
  return new Uint8Array([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);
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

/** A described COMM frame: encoding + language + description NUL text. */
function describedCommFrame(description: string, text: string): Uint8Array {
  return frame(
    "COMM",
    cat(
      new Uint8Array([3]),
      enc.encode("eng"),
      enc.encode(description),
      new Uint8Array([0]),
      enc.encode(text),
    ),
  );
}

/** APEv2 item: 4-byte value size, 4-byte flags, key NUL, value. */
function apeItem(key: string, value: Uint8Array, flags: number): Uint8Array {
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, value.length, true);
  new DataView(head.buffer).setUint32(4, flags, true);
  return cat(head, enc.encode(key), new Uint8Array([0]), value);
}

function apeText(key: string, value: string): Uint8Array {
  return apeItem(key, enc.encode(value), 0);
}

/** One APE text item carrying NUL-separated values (the multi-value shape). */
function apeMulti(key: string, values: string[]): Uint8Array {
  return apeItem(key, enc.encode(values.join("\0")), 0);
}

const APE_BINARY = 2; // Item::Binary, encoded as (type << 1).

/** Footer-only APEv2 tag (no header), as most writers append it. */
function apev2Tag(items: Uint8Array[]): Uint8Array {
  const body = items.reduce((total, item) => total + item.length, 0);
  const footer = new Uint8Array(32);
  footer.set(enc.encode("APETAGEX"), 0);
  const view = new DataView(footer.buffer);
  view.setUint32(8, 2000, true); // version
  view.setUint32(12, body + 32, true); // tag size, footer included
  view.setUint32(16, items.length, true); // item count
  return cat(...items, footer);
}

/**
 * ID3v1 block; `comment` occupies the 28 bytes before the track byte (v1.1).
 * `comment30` fills the whole 30-byte field and leaves no v1.1 marker (v1.0):
 * TagLib's renderer truncates it to 28 bytes + NUL + track unless the save
 * path restores it (Task 10).
 */
function id3v1Tag(fields: {
  title?: string;
  artist?: string;
  album?: string;
  comment?: string;
  comment30?: string;
  genre?: number;
}): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(enc.encode("TAG"), 0);
  const put = (offset: number, width: number, value: string | undefined) => {
    if (value === undefined) return;
    tag.set(enc.encode(value).subarray(0, width), offset);
  };
  put(3, 30, fields.title);
  put(33, 30, fields.artist);
  put(63, 30, fields.album);
  put(97, 28, fields.comment);
  put(97, 30, fields.comment30);
  tag[127] = fields.genre ?? 255;
  return tag;
}

function id3v2Tag(frames: Uint8Array[]): Uint8Array {
  const body = frames.reduce((total, part) => total + part.length, 0);
  return cat(
    enc.encode("ID3"),
    new Uint8Array([4, 0, 0]),
    synchsafe(body),
    ...frames,
  );
}

interface Mp3Seed {
  readonly id3v2?: Uint8Array[] | undefined;
  readonly ape?: Uint8Array[] | undefined;
  readonly id3v1?: Parameters<typeof id3v1Tag>[0] | undefined;
}

let plainMp3: Uint8Array | undefined;

/**
 * Build an MP3 from the fixture's audio frames plus exactly the requested tag
 * blocks. The fixture itself carries only an ID3v2 tag; any trailing ID3v1 is
 * trimmed so a seed never inherits hidden payloads.
 */
async function mp3With(seed: Mp3Seed): Promise<Uint8Array> {
  plainMp3 ??= new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const plain = plainMp3;
  const tagSize =
    (plain[6] << 21) | (plain[7] << 14) | (plain[8] << 7) | plain[9];
  let audio = plain.subarray(10 + tagSize);
  if (
    dec.decode(audio.subarray(audio.length - 128, audio.length - 125)) === "TAG"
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

/** The shipped FLAC plus a hand-rendered ID3v2 tag ahead of the fLaC stream. */
async function flacWithPrependedId3(frames: Uint8Array[]): Promise<Uint8Array> {
  const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
  return cat(id3v2Tag(frames), flac);
}

/** The shipped FLAC plus a hand-rendered ID3v1.0 block after the stream. */
async function flacWithId3v10(
  title: string,
  comment30: string,
): Promise<Uint8Array> {
  const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
  return cat(flac, id3v1Tag({ title, comment30 }));
}

/** The same, with the Vorbis-comment block removed (no on-disk Xiph block). */
async function flacWithoutXiph(id3Frames: Uint8Array[]): Promise<Uint8Array> {
  const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
  const blocks: Uint8Array[] = [];
  let at = 4;
  for (;;) {
    const header = flac[at];
    const length = (flac[at + 1] << 16) | (flac[at + 2] << 8) | flac[at + 3];
    if ((header & 0x7f) !== 4) blocks.push(flac.slice(at, at + 4 + length));
    at += 4 + length;
    if (header & 0x80) break;
  }
  blocks.forEach((block, index) => {
    block[0] = (block[0] & 0x7f) | (index === blocks.length - 1 ? 0x80 : 0);
  });
  return cat(
    id3v2Tag(id3Frames),
    flac.subarray(0, 4),
    ...blocks,
    flac.subarray(at),
  );
}

/** The Task 0 empty-EBML fixture: header + Segment of unknown size. */
function matroskaAudio(): Uint8Array {
  return new Uint8Array([
    0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff,
    0xff, 0xff, 0xff, 0xff, 0xff,
  ]);
}

function ebmlVintSize(value: number): Uint8Array {
  let length = 1;
  while (value >= 2 ** (7 * length) - 1) length++;
  const out = new Uint8Array(length);
  let rest = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = rest & 0xff;
    rest = Math.floor(rest / 256);
  }
  out[0] |= 1 << (8 - length);
  return out;
}

function ebmlId(id: number): Uint8Array {
  const bytes: number[] = [];
  let rest = id;
  while (rest > 0) {
    bytes.unshift(rest & 0xff);
    rest = Math.floor(rest / 256);
  }
  return new Uint8Array(bytes);
}

function ebmlElement(id: number, payload: Uint8Array): Uint8Array {
  return cat(ebmlId(id), ebmlVintSize(payload.length), payload);
}

/**
 * A Matroska file carrying a global TITLE and a track-UID-targeted TITLE
 * (Targets/TagTrackUID 42), the shape Task 0 measured for property writes.
 */
function matroskaWithUidTitle(): Uint8Array {
  const utf8 = (text: string) => ebmlElement(0x4487, enc.encode(text));
  const simpleTag = (name: string, text: string) =>
    ebmlElement(0x67c8, cat(ebmlElement(0x45a3, enc.encode(name)), utf8(text)));
  const globalTag = ebmlElement(0x7373, simpleTag("TITLE", "Global Title"));
  const targets = ebmlElement(
    0x63c0,
    ebmlElement(0x63c5, new Uint8Array([42])),
  );
  const trackTag = ebmlElement(
    0x7373,
    cat(targets, simpleTag("TITLE", "Track Title")),
  );
  const tags = ebmlElement(0x1254c367, cat(globalTag, trackTag));
  return cat(matroskaAudio(), tags);
}

// --- physical assertions ----------------------------------------------------

function textOf(body: Uint8Array): string {
  // First body byte is the text-encoding marker; values are UTF-8 and may be
  // NUL-terminated (single-value text frames) or NUL-separated.
  return dec.decode(body.subarray(1)).replace(/\0+$/, "");
}

function hasBytes(haystack: Uint8Array, needle: string): boolean {
  return containsBytes(haystack, enc.encode(needle));
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

/** UTF-16LE byte pattern (ASF attribute names and values). */
function utf16le(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = code >>> 8;
  }
  return out;
}

function hasUtf16le(haystack: Uint8Array, text: string): boolean {
  const bytes = utf16le(text);
  outer: for (let i = 0; i + bytes.length <= haystack.length; i++) {
    for (let j = 0; j < bytes.length; j++) {
      if (haystack[i + j] !== bytes[j]) continue outer;
    }
    return true;
  }
  return false;
}

function id3v1AtEnd(bytes: Uint8Array):
  | {
      title: string;
      artist: string;
      album: string;
      comment: string;
      genre: number;
    }
  | undefined {
  if (bytes.length < 128) return undefined;
  const tag = bytes.subarray(bytes.length - 128);
  if (dec.decode(tag.subarray(0, 3)) !== "TAG") return undefined;
  const field = (offset: number, width: number): string => {
    const slice = tag.subarray(offset, offset + width);
    const nul = slice.indexOf(0);
    return dec.decode(nul === -1 ? slice : slice.subarray(0, nul));
  };
  return {
    title: field(3, 30),
    artist: field(33, 30),
    album: field(63, 30),
    comment: field(97, 28),
    genre: tag[127] ?? 255,
  };
}

/** A single-value ID3v2 text frame body, or undefined when absent. */
function textFrameValue(
  frames: { id: string; data: Uint8Array }[],
  id: string,
): string | undefined {
  const match = frames.filter((entry) => entry.id === id);
  return match.length === 0 ? undefined : textOf(match[0].data);
}

interface RiffChunk {
  id: string;
  payload: Uint8Array;
}

function riffChunks(bytes: Uint8Array): RiffChunk[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: RiffChunk[] = [];
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = decLatin1.decode(bytes.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    chunks.push({ id, payload: bytes.slice(at + 8, at + 8 + size) });
    at += 8 + size + (size % 2);
  }
  return chunks;
}

function buildRiff(chunks: RiffChunk[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const chunk of chunks) {
    parts.push(enc.encode(chunk.id), le32(chunk.payload.length), chunk.payload);
    if (chunk.payload.length % 2) parts.push(new Uint8Array(1));
  }
  const body = cat(...parts);
  return cat(enc.encode("RIFF"), le32(body.length), enc.encode("WAVE"), body);
}

function infoFields(bytes: Uint8Array): Record<string, string> {
  const list = riffChunks(bytes).find(
    (chunk) =>
      chunk.id === "LIST" &&
      decLatin1.decode(chunk.payload.subarray(0, 4)) === "INFO",
  );
  if (!list) throw new Error("fixture has no RIFF INFO chunk");
  const view = new DataView(
    list.payload.buffer,
    list.payload.byteOffset,
    list.payload.byteLength,
  );
  const fields: Record<string, string> = {};
  let at = 4;
  while (at + 8 <= list.payload.length) {
    const id = decLatin1.decode(list.payload.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    const raw = list.payload.subarray(at + 8, at + 8 + size);
    const nul = raw.indexOf(0);
    fields[id] = decLatin1.decode(nul === -1 ? raw : raw.subarray(0, nul));
    at += 8 + size + (size % 2);
  }
  return fields;
}

/** Replace one RIFF INFO field and rebuild the chunk sizes. */
function patchInfoField(
  bytes: Uint8Array,
  id: string,
  value: string,
): Uint8Array {
  const chunks = riffChunks(bytes);
  const index = chunks.findIndex(
    (chunk) =>
      chunk.id === "LIST" &&
      decLatin1.decode(chunk.payload.subarray(0, 4)) === "INFO",
  );
  if (index === -1) throw new Error("fixture has no RIFF INFO chunk");
  const list = chunks[index];
  const view = new DataView(
    list.payload.buffer,
    list.payload.byteOffset,
    list.payload.byteLength,
  );
  const parts: Uint8Array[] = [enc.encode("INFO")];
  let at = 4;
  while (at + 8 <= list.payload.length) {
    const fieldId = decLatin1.decode(list.payload.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    const raw = list.payload.subarray(at + 8, at + 8 + size);
    const nul = raw.indexOf(0);
    const text =
      fieldId === id
        ? value
        : decLatin1.decode(nul === -1 ? raw : raw.subarray(0, nul));
    const encoded = enc.encode(`${text}\0`);
    parts.push(enc.encode(fieldId), le32(encoded.length), encoded);
    if (encoded.length % 2) parts.push(new Uint8Array(1));
    at += 8 + size + (size % 2);
  }
  chunks[index] = { id: "LIST", payload: cat(...parts) };
  return buildRiff(chunks);
}

function riffId3Payload(bytes: Uint8Array): Uint8Array {
  const chunk = riffChunks(bytes).find((entry) => entry.id.trim() === "ID3");
  if (!chunk) throw new Error("saved WAV has no ID3 chunk");
  return chunk.payload;
}

/**
 * The fixture every MPEG physical scenario starts from: all seven basic fields
 * in ID3v2 and ID3v1 (deliberately different values), an APEv2 tag holding its
 * own ARTIST/COMMENT/TITLE, and one binary APEv2 item that only a whole-map
 * rewrite would disturb.
 */
function fullSeed(): Mp3Seed {
  return {
    id3v2: [
      textFrame("TIT2", "V2Title"),
      textFrame("TPE1", "V2Artist"),
      textFrame("TALB", "V2Album"),
      textFrame("TCON", "Rock"),
      textFrame("TDRC", "2020"),
      textFrame("TRCK", "3"),
      frame("COMM", cat(new Uint8Array([3]), enc.encode("eng\0V2Comment"))),
    ],
    ape: [
      apeText("TITLE", "ApeTitle"),
      apeText("ARTIST", "ApeArtist"),
      apeText("COMMENT", "ApeHiddenComment"),
      apeItem("CUSTOM", new Uint8Array([9, 8, 7, 6]), APE_BINARY),
    ],
    id3v1: {
      title: "V1Title",
      artist: "V1Artist",
      album: "V1Album",
      comment: "V1Comment",
      genre: 17,
    },
  };
}

let taglibs: Record<Backend, TagLib>;
let wavSeed: Uint8Array;
let wmaSeed: Uint8Array;
let dsdiffSeed: Uint8Array;

beforeAll(async () => {
  taglibs = {
    wasi: await TagLib.initialize({ forceWasmType: "wasi" }),
    emscripten: await TagLib.initialize({ forceWasmType: "emscripten" }),
  };
  wavSeed = patchInfoField(
    new Uint8Array(await readFile(FIXTURE_PATH.wav)),
    "IART",
    "InfoArtist",
  );
  wmaSeed = new Uint8Array(await readFile(FIXTURE_PATH.wma));
  dsdiffSeed = new Uint8Array(
    await readFile(resolve("lib/taglib/tests/data/empty10ms.dff")),
  );
});

describe("deltas reach every owning tag only", () => {
  for (const backend of BACKENDS) {
    // Baseline at HEAD: TagUnion::setArtist already clears all three tags.
    // Kept as the regression guard for "clear one key, nothing else".
    it(`[${backend}] a typed clear removes only that key's frames and preserves distinct payloads`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        file.tag().setArtist("");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();

        expect(file.getId3v2Frames("TPE1")).toStrictEqual([]);
        expect(id3v1AtEnd(saved)).toStrictEqual({
          title: "V1Title",
          artist: "",
          album: "V1Album",
          comment: "V1Comment",
          genre: 17,
        });
        expect(
          hasBytes(saved, "ApeHiddenComment"),
          "APE comment survives",
        ).toBe(true);
        expect(hasBytes(saved, "CUSTOM"), "APE binary item key survives").toBe(
          true,
        );
        expect(
          hasBytes(saved, "ApeArtist"),
          "the cleared APE ARTIST is gone",
        ).toBe(false);
      } finally {
        file.dispose();
      }
    });

    // RED at the base commit on WASI: MPEG::File::setProperties only writes
    // ID3v2/ID3v1, so the APEv2 ARTIST survived a public clear.
    it(`[${backend}] setProperty("artist", "") clears an APEv2 artist`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        file.setProperty("artist", "");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();

        expect(file.getId3v2Frames("TPE1")).toStrictEqual([]);
        expect(hasBytes(saved, "ApeArtist")).toBe(false);
        expect(id3v1AtEnd(saved)?.artist).toStrictEqual("");
        expect(id3v1AtEnd(saved)?.comment).toStrictEqual("V1Comment");
      } finally {
        file.dispose();
      }
    });

    // RED at the base commit on WASI: the APEv2-only comment was never a write
    // target for the replace-style property map.
    it(`[${backend}] setComment("") clears an APEv2-only comment`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        file.tag().setComment("");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();

        expect(hasBytes(saved, "ApeHiddenComment")).toBe(false);
        expect(id3v1AtEnd(saved)?.comment).toStrictEqual("");
        expect(id3v1AtEnd(saved)?.title).toStrictEqual("V1Title");
      } finally {
        file.dispose();
      }
    });

    // RED at the base commit on WASI: the merged projection fed
    // MPEG::File::setProperties, which rewrote ID3v1 and fabricated ID3v2.
    // Review Focus 1: the conflicting secondary ARTISTs (APEv2 and ID3v1)
    // must survive byte-for-byte, not merely keep their key.
    it(`[${backend}] a title-only setProperties leaves the secondary tags untouched`, async () => {
      const seed = await mp3With(fullSeed());
      const seedId3v1 = seed.subarray(seed.length - 128);
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperties({ title: ["NewTitle"] });
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();

        expect(file.tag().title).toStrictEqual("NewTitle");
        expect(file.getId3v2Frames("TPE1")).toHaveLength(1);
        expect(textFrameValue(file.getId3v2Frames(), "TPE1")).toStrictEqual(
          "V2Artist",
        );
        expect(
          containsBytes(saved, apeText("ARTIST", "ApeArtist")),
          "the APEv2 ARTIST item is byte-identical",
        ).toBe(true);
        const savedId3v1 = saved.subarray(saved.length - 128);
        expect(
          savedId3v1.subarray(33, 63),
          "the ID3v1 ARTIST field is byte-identical",
        ).toStrictEqual(seedId3v1.subarray(33, 63));
        expect(id3v1AtEnd(saved)).toStrictEqual({
          title: "NewTitle",
          artist: "V1Artist",
          album: "V1Album",
          comment: "V1Comment",
          genre: 17,
        });
      } finally {
        file.dispose();
      }
    });

    // RED at the base commit on WASI on the ID3v1 half (the full-map rewrite
    // materialized the projected secondaries); the APE half is the
    // primary-only rule. COMPILATION projects to the native TCMP frame, so its
    // literal APE item key would be visible if APE received the write.
    it(`[${backend}] a nonbasic write lands on the primary tag only`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        file.setProperties({ compilation: ["1"] });
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();

        expect(file.properties().compilation).toStrictEqual(["1"]);
        expect(textFrameValue(file.getId3v2Frames(), "TCMP")).toStrictEqual(
          "1",
        );
        expect(hasBytes(saved, "COMPILATION")).toBe(false);
        expect(hasBytes(saved, "ApeArtist")).toBe(true);
        expect(id3v1AtEnd(saved)).toStrictEqual({
          title: "V1Title",
          artist: "V1Artist",
          album: "V1Album",
          comment: "V1Comment",
          genre: 17,
        });
      } finally {
        file.dispose();
      }
    });

    // Baseline at both backends: the two call shapes share one entry point.
    it(`[${backend}] setProperty and setProperties produce identical results`, async () => {
      const first = await taglibs[backend].open(await mp3With(fullSeed()));
      const second = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        first.setProperty("title", "SameTitle");
        second.setProperties({ title: ["SameTitle"] });
        expect(first.save()).toStrictEqual(true);
        expect(second.save()).toStrictEqual(true);

        expect(first.properties()).toStrictEqual(second.properties());
        expect(first.getId3v2Frames("TIT2")).toStrictEqual(
          second.getId3v2Frames("TIT2"),
        );
        expect(id3v1AtEnd(first.getFileBuffer())).toStrictEqual(
          id3v1AtEnd(second.getFileBuffer()),
        );
        expect(hasBytes(first.getFileBuffer(), "ApeArtist")).toBe(true);
      } finally {
        first.dispose();
        second.dispose();
      }
    });

    // Baseline at both backends: [] is a clear, [""] is a literal empty value.
    it(`[${backend}] [""] is an empty value while [] is a clear`, async () => {
      const emptyValue = await taglibs[backend].open(await mp3With(fullSeed()));
      const clear = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        emptyValue.setProperties({ title: [""] });
        clear.setProperties({ title: [] });

        // The snapshot reports the distinction on both backends. Frame state
        // before a save is backend-specific (Emscripten applies immediately,
        // WASI stages), so the physical assertion runs after the save below.
        expect(emptyValue.properties().title).toStrictEqual([""]);
        expect(clear.properties().title).toBeUndefined();

        if (backend === "emscripten") {
          const valueFrames = emptyValue.getId3v2Frames("TIT2");
          expect(valueFrames).toHaveLength(1);
          expect(textOf(valueFrames[0].data)).toStrictEqual("");
          expect(clear.getId3v2Frames("TIT2")).toStrictEqual([]);
        }
      } finally {
        emptyValue.dispose();
        clear.dispose();
      }
    });

    // RED at the base commit on WASI: the snapshot replay materialized every
    // basic field into a new ID3v2 tag.
    it(`[${backend}] setLyrics fabricates no basic-field writes`, async () => {
      const seed = fullSeed();
      const file = await taglibs[backend].open(
        await mp3With({ ape: seed.ape, id3v1: seed.id3v1 }),
      );
      try {
        file.setLyrics([{ text: "LYRIC" }]);
        // "keep" disables MPEG's ID3v1 -> ID3v2 fill so the assertion sees the
        // write path alone.
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);

        const reopened = await taglibs[backend].open(file.getFileBuffer());
        try {
          expect(reopened.getId3v2Frames("TPE1")).toStrictEqual([]);
          expect(reopened.getId3v2Frames("TIT2")).toStrictEqual([]);
          expect(reopened.getLyrics().map((lyric) => lyric.text)).toStrictEqual(
            ["LYRIC"],
          );
          expect(id3v1AtEnd(reopened.getFileBuffer())?.artist).toStrictEqual(
            "V1Artist",
          );
        } finally {
          reopened.dispose();
        }
      } finally {
        file.dispose();
      }
    });

    // Baseline at both backends: a user property named CHANGED must survive.
    // It is an ordinary property, not a retired directive (the v1 plan used
    // CHANGED as its pre-cutover control key); mutation-testing the directive
    // skip list must fail this case.
    it(`[${backend}] a user property named CHANGED round-trips`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      let saved: Uint8Array;
      try {
        file.setProperty("CHANGED", "user-value");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.getProperty("CHANGED")).toStrictEqual(["user-value"]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

describe("pending raw ID3v2 frames outrank typed writes", () => {
  const RAW_TITLE = new Uint8Array([3, 0x52, 0x41, 0x57]); // encoding + "RAW"

  for (const backend of BACKENDS) {
    // RED at the base commit on Emscripten (Task 7 fixes it); the WASI apply
    // order already let the raw frame win in one save. Asserted on the saved
    // bytes because the typed write is staged until save on WASI.
    it(`[${backend}] a raw replacement suppresses only the typed ID3v2 mutation`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      let saved: Uint8Array;
      try {
        file.setId3v2Frames("TIT2", [RAW_TITLE]);
        file.tag().setTitle("TypedTitle");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        const tit2 = reopened.getId3v2Frames("TIT2");
        expect(tit2).toHaveLength(1);
        expect(tit2[0].data).toStrictEqual(RAW_TITLE);
        expect(id3v1AtEnd(reopened.getFileBuffer())?.title).toStrictEqual(
          "TypedTitle",
        );
      } finally {
        reopened.dispose();
      }
    });

    // Baseline at both backends (the later imperative raw write wins).
    it(`[${backend}] a raw replacement after a typed write wins`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      let saved: Uint8Array;
      try {
        file.tag().setTitle("TypedTitle");
        file.setId3v2Frames("TIT2", [RAW_TITLE]);
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.getId3v2Frames("TIT2")[0]?.data).toStrictEqual(
          RAW_TITLE,
        );
      } finally {
        reopened.dispose();
      }
    });

    // RED at the base commit on Emscripten (Task 7). On WASI the same-save
    // raw apply already won; the guard is the saved frame set.
    it(`[${backend}] a raw removal blocks recreation by a later typed write`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      let saved: Uint8Array;
      try {
        file.removeId3v2Frames("TIT2");
        file.tag().setTitle("TypedTitle");
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.getId3v2Frames("TIT2")).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    });

    // RED at the base commit on Emscripten before Task 7 (the typed write
    // recreated TIT2); the second half proves a successful save settles the
    // pending raw state.
    it(`[${backend}] a successful save settles the pending raw removal`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        file.removeId3v2Frames("TIT2");
        file.tag().setTitle("Suppressed");
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);

        // The raw removal is now on disk and no longer pending: a typed write
        // applies normally again.
        file.tag().setTitle("AfterSettle");
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        expect(file.getId3v2Frames("TIT2")).toHaveLength(1);
        expect(textFrameValue(file.getId3v2Frames(), "TIT2")).toStrictEqual(
          "AfterSettle",
        );
      } finally {
        file.dispose();
      }
    });
  }
});

describe("int-pair delta normalization", () => {
  for (const backend of BACKENDS) {
    // Baseline: the old full-map fold; guards the delta-time fold.
    it(`[${backend}] folds a separate total into the number field exactly once`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        file.setProperties({
          trackNumber: ["5"],
          totalTracks: ["12"],
        });
        expect(file.save()).toStrictEqual(true);
        expect(file.properties().trackNumber).toStrictEqual(["5/12"]);
        expect(file.properties().totalTracks).toBeUndefined();
      } finally {
        file.dispose();
      }
    });

    // Baseline: setTrack routes the pair through setProperty.
    it(`[${backend}] setTrack preserves an existing stated total`, async () => {
      const seed = fullSeed();
      const file = await taglibs[backend].open(
        await mp3With({
          ...seed,
          id3v2: [
            ...(seed.id3v2 ?? []).filter((_, index) => index !== 5),
            textFrame("TRCK", "3/12"),
          ],
        }),
      );
      try {
        file.tag().setTrack(5);
        expect(file.save()).toStrictEqual(true);
        expect(file.properties().trackNumber).toStrictEqual(["5/12"]);
      } finally {
        file.dispose();
      }
    });
  }
});

describe("public cutover: saved bytes", () => {
  for (const backend of BACKENDS) {
    // RED at the base commit on WASI: the full snapshot rewrote INFO IART from
    // the merged projection (which surfaces ID3v2's "Prince").
    it(`[${backend}] a WAV title edit keeps the distinct RIFF INFO artist`, async () => {
      const file = await taglibs[backend].open(wavSeed.slice());
      try {
        file.setProperty("title", "NewTitle");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();

        const info = infoFields(saved);
        const before = infoFields(wavSeed);
        expect(info.INAM).toStrictEqual("NewTitle");
        // Every other INFO field the seed held is byte-identical.
        for (const [id, value] of Object.entries(before)) {
          if (id === "INAM") continue;
          expect(info[id], `INFO ${id} untouched`).toStrictEqual(value);
        }
        expect(info.IART).toStrictEqual("InfoArtist");

        const id3 = riffId3Payload(saved);
        expect(hasBytes(id3, "TPE1"), "ID3v2 TPE1 survives").toBe(true);
        expect(hasBytes(id3, "Prince"), "ID3v2 artist untouched").toBe(true);
        expect(hasBytes(id3, "NewTitle")).toBe(true);
      } finally {
        file.dispose();
      }
    });

    // RED at the base commit on WASI: FLAC::File::setProperties only writes
    // the Xiph comment, so the embedded ID3v2 TPE1 survived a public clear.
    // The described COMM must survive that clear physically.
    it(`[${backend}] a FLAC clear reaches the embedded ID3v2 and keeps its described COMM`, async () => {
      const seed = await flacWithPrependedId3([
        textFrame("TPE1", "Id3 Artist"),
        describedCommFrame("iTunNORM", "00000NORM"),
      ]);
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.setProperty("artist", "");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();

        expect(hasBytes(saved, "TPE1"), "TPE1 removed").toBe(false);
        expect(hasBytes(saved, "Id3 Artist")).toBe(false);
        expect(hasBytes(saved, "ARTIST=Prince"), "Xiph ARTIST removed").toBe(
          false,
        );
        expect(hasBytes(saved, "00000NORM"), "described COMM survives").toBe(
          true,
        );
        expect(hasBytes(saved, "iTunNORM")).toBe(true);
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().artist).toBeUndefined();
      } finally {
        reopened.dispose();
      }
    });

    // Baseline at both backends: the ID3v1-only fields are distinct and the
    // delta does not fabricate ID3v2 content beyond the edit.
    it(`[${backend}] an ID3v1-only file keeps its other fields across a title write`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v1: {
            title: "V1Title",
            artist: "V1Artist",
            album: "V1Album",
            comment: "V1Comment",
            genre: 17,
          },
        }),
      );
      try {
        file.setProperty("title", "NewTitle");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(id3v1AtEnd(saved)).toStrictEqual({
          title: "NewTitle",
          artist: "V1Artist",
          album: "V1Album",
          comment: "V1Comment",
          genre: 17,
        });
        expect(file.properties().title).toStrictEqual(["NewTitle"]);
      } finally {
        file.dispose();
      }
    });

    // Review Focus 2: an omitted APE sibling survives a single-key edit, for
    // a custom text item as well as a standard one.
    it(`[${backend}] clearing ARTIST keeps a custom APE text item`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          ape: [
            apeText("ARTIST", "ApeArtist"),
            apeText("CUSTOMTEXT", "CustomValue"),
          ],
        }),
      );
      try {
        file.setProperty("artist", "");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(hasBytes(saved, "ARTIST\0ApeArtist")).toBe(false);
        expect(
          containsBytes(saved, apeText("CUSTOMTEXT", "CustomValue")),
          "the custom APE text item is byte-identical",
        ).toBe(true);
      } finally {
        file.dispose();
      }
    });

    // Review Focus 1/Task 12 Step 1a: a field that only ID3v1 carries clears
    // through the delta on both backends, with the other ID3v1 fields intact
    // and no ID3v2 artist frame fabricated.
    it(`[${backend}] clearing an ID3v1-only field leaves its siblings`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v1: {
            title: "V1Title",
            artist: "V1Artist",
            album: "V1Album",
            comment: "V1Comment",
            genre: 17,
          },
        }),
      );
      try {
        file.setProperty("artist", "");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(id3v1AtEnd(saved)?.artist).toStrictEqual("");
        expect(id3v1AtEnd(saved)?.title).toStrictEqual("V1Title");
        expect(id3v1AtEnd(saved)?.album).toStrictEqual("V1Album");
        // The default Duplicate pass still fills an untouched field from the
        // other tag; the cleared ARTIST has no value left to fill from.
        expect(hasBytes(saved, "TPE1"), "no refilled ID3v2 artist").toBe(false);
      } finally {
        file.dispose();
      }
    });

    // RED at the base commit on WASI for the APE half: MPEG::File::setProperties
    // never touched APEv2, so a clear left the item and a write left both
    // values. The multi-value item is the shape a scalar rewrite collapses.
    it(`[${backend}] multi-value APEv2 survives an edit and clears as one item`, async () => {
      const seed = await mp3With({
        ape: [apeMulti("ARTIST", ["Bob", "Bea"]), apeText("TITLE", "ApeTitle")],
      });
      const kept = await taglibs[backend].open(seed.slice());
      try {
        kept.setProperty("title", "NewTitle");
        expect(kept.save()).toStrictEqual(true);
        const saved = kept.getFileBuffer();
        expect(hasBytes(saved, "Bob")).toBe(true);
        expect(hasBytes(saved, "Bea")).toBe(true);
        expect(hasBytes(saved, "NewTitle")).toBe(true);
      } finally {
        kept.dispose();
      }

      const cleared = await taglibs[backend].open(seed.slice());
      try {
        cleared.setProperty("artist", "");
        expect(cleared.save()).toStrictEqual(true);
        const saved = cleared.getFileBuffer();
        expect(hasBytes(saved, "Bob")).toBe(false);
        expect(hasBytes(saved, "Bea")).toBe(false);
        expect(hasBytes(saved, "ApeTitle"), "TITLE item survives").toBe(true);
      } finally {
        cleared.dispose();
      }

      const written = await taglibs[backend].open(seed.slice());
      try {
        written.setProperties({ artist: ["X", "Y"] });
        expect(written.save()).toStrictEqual(true);
        const saved = written.getFileBuffer();
        expect(hasBytes(saved, "X\0Y"), "one APE item, two values").toBe(true);
      } finally {
        written.dispose();
      }
    });

    // Baseline at both backends: the single-tag replace path applies the
    // delta to the tag's own map; unrelated attributes survive.
    it(`[${backend}] an ASF typed clear removes only the artist attribute`, async () => {
      const file = await taglibs[backend].open(wmaSeed.slice());
      let saved: Uint8Array;
      try {
        file.setProperty("artist", "");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
        expect(hasUtf16le(saved, "WM/ArtistName")).toBe(false);
        expect(hasUtf16le(saved, "Kiss"), "title survives").toBe(true);
        expect(hasUtf16le(saved, "Parade"), "album survives").toBe(true);
        expect(
          hasUtf16le(saved, "AUTHOR"),
          "unrelated attribute survives",
        ).toBe(true);
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().artist).toBeUndefined();
        expect(reopened.properties().title).toStrictEqual(["Kiss"]);
      } finally {
        reopened.dispose();
      }
    });

    // WASI only: the no-Xiph-block reconciliation is wired into the WASI save
    // path. Embind's save cannot reach a post-save targeted Xiph removal
    // without a new native entry, which Task 8 is not allowed to add; the
    // both-backend FLAC case above uses an existing Xiph block.
    it("[wasi] a FLAC without a Xiph block does not leak a described COMM", async () => {
      const seed = await flacWithoutXiph([
        textFrame("TPE1", "Id3 Artist"),
        describedCommFrame("iTunNORM", "00000NORM"),
      ]);
      const file = await taglibs.wasi.open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setTitle("Keep");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(hasBytes(saved, "COMMENT="), "no leaked Xiph comment").toBe(false);
      expect(hasBytes(saved, "00000NORM"), "described COMM survives").toBe(
        true,
      );
      expect(
        hasBytes(saved, "ARTIST=Id3 Artist"),
        "the untouched ID3v2 artist stays readable through Xiph",
      ).toBe(true);

      const reopened = await taglibs.wasi.open(saved);
      try {
        expect(reopened.properties().comment).toBeUndefined();
        expect(reopened.properties().title).toStrictEqual(["Keep"]);
        expect(reopened.properties().artist).toStrictEqual(["Id3 Artist"]);
      } finally {
        reopened.dispose();
      }
    });

    // Baseline at both backends: Matroska's own setProperties keeps
    // UID-targeted titles; a delta must not degrade to a scalar setter.
    it(`[${backend}] a Matroska TITLE write keeps a UID-targeted title`, async () => {
      const file = await taglibs[backend].open(matroskaWithUidTitle());
      try {
        file.setProperties({ title: ["New Global"] });
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(hasBytes(saved, "New Global")).toBe(true);
        expect(hasBytes(saved, "Track Title"), "UID title survives").toBe(true);
        expect(hasBytes(saved, "Global Title"), "old global title gone").toBe(
          false,
        );
      } finally {
        file.dispose();
      }
    });

    // Baseline at both backends: DSDIFF's union tag holds an ID3v2 with a
    // described COMM; an unrelated title edit must not disturb it.
    it(`[${backend}] a DSDIFF title edit keeps a described COMM`, async () => {
      const taglib = taglibs[backend];
      const seeded = await taglib.open(dsdiffSeed.slice());
      let seedBytes: Uint8Array;
      try {
        seeded.setProperties({
          title: ["Original Title"],
          artist: ["Original Artist"],
          "COMMENT:ITUNNORM": ["00000NORM"],
        });
        expect(seeded.save()).toStrictEqual(true);
        seedBytes = seeded.getFileBuffer();
      } finally {
        seeded.dispose();
      }

      const file = await taglib.open(seedBytes.slice());
      try {
        file.setProperty("title", "New Title");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(hasBytes(saved, "00000NORM"), "described COMM survives").toBe(
          true,
        );
      } finally {
        file.dispose();
      }

      const reopened = await taglib.open(seedBytes.slice());
      try {
        reopened.setProperty("title", "New Title");
        reopened.save();
        expect(reopened.getProperty("COMMENT:ITUNNORM")).toStrictEqual([
          "00000NORM",
        ]);
        expect(reopened.properties().artist).toStrictEqual(["Original Artist"]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

/**
 * Task 10: the save masks consume the mutation-time dirty bits, and the
 * default Duplicate pass may fill missing fields but must not overwrite an
 * explicit delta or recreate a raw-removed frame. ID3v1's v1.1 renderer
 * truncates a valid 30-byte v1.0 comment on every save that renders the tag;
 * the save paths restore that region unless the delta touched COMMENT or
 * TRACKNUMBER.
 */
describe("save masks and duplicate control (Task 10)", () => {
  const COMMENT30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";

  function trailingId3v1Block(bytes: Uint8Array): Uint8Array | undefined {
    if (bytes.length < 128) return undefined;
    const block = bytes.subarray(bytes.length - 128);
    return dec.decode(block.subarray(0, 3)) === "TAG" ? block : undefined;
  }

  for (const backend of BACKENDS) {
    // RED at the base commit: the keep mask was ID3v2-only, so the APEv2
    // mutation applied by the delta never reached the file.
    it(`[${backend}] an APEv2-only artist clear is saved under id3v1 keep`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [textFrame("TIT2", "V2Title")],
          ape: [apeText("ARTIST", "ApeArtist"), apeText("TITLE", "ApeTitle")],
          id3v1: { title: "V1Title", artist: "V1Artist" },
        }),
      );
      try {
        file.setProperty("artist", "");
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        const saved = file.getFileBuffer();

        expect(hasBytes(saved, "ApeArtist"), "APE ARTIST removed").toBe(false);
        expect(hasBytes(saved, "ApeTitle"), "untouched APE item").toBe(true);
        // "keep" never rewrites ID3v1, even though the delta cleared it.
        expect(id3v1AtEnd(saved)).toStrictEqual({
          title: "V1Title",
          artist: "V1Artist",
          album: "",
          comment: "",
          genre: 255,
        });
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] an APEv2-only artist clear is saved under id3v1 remove`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [textFrame("TIT2", "V2Title")],
          ape: [apeText("ARTIST", "ApeArtist"), apeText("TITLE", "ApeTitle")],
          id3v1: { title: "V1Title", artist: "V1Artist" },
        }),
      );
      try {
        file.setProperty("artist", "");
        expect(file.save({ id3v1: "remove" })).toStrictEqual(true);
        const saved = file.getFileBuffer();

        expect(hasBytes(saved, "ApeArtist")).toBe(false);
        expect(hasBytes(saved, "ApeTitle")).toBe(true);
        expect(id3v1AtEnd(saved), "ID3v1 stripped").toBeUndefined();
      } finally {
        file.dispose();
      }
    });

    // RED at the base commit: the written APE value was never saved, so the
    // APE item kept its old bytes.
    for (const mode of ["keep", "remove"] as const) {
      it(`[${backend}] an APEv2-only artist write is saved under id3v1 ${mode}`, async () => {
        const file = await taglibs[backend].open(
          await mp3With({
            id3v2: [textFrame("TIT2", "V2Title")],
            ape: [apeText("ARTIST", "ApeArtist")],
            id3v1: { title: "V1Title", artist: "V1Artist" },
          }),
        );
        try {
          file.setProperty("artist", "NewArtist");
          expect(file.save({ id3v1: mode })).toStrictEqual(true);
          const saved = file.getFileBuffer();

          expect(hasBytes(saved, "ARTIST\0NewArtist")).toBe(true);
          expect(hasBytes(saved, "ApeArtist")).toBe(false);
          const v1 = id3v1AtEnd(saved);
          if (mode === "keep") {
            expect(v1?.artist, "keep leaves ID3v1 alone").toStrictEqual(
              "V1Artist",
            );
          } else {
            expect(v1, "remove strips ID3v1").toBeUndefined();
          }
        } finally {
          file.dispose();
        }
      });
    }

    // RED at the base commit: the emptied APE tag stayed on disk because the
    // mutation never reached the save mask.
    it(`[${backend}] removing the last APE item strips the tag`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [textFrame("TIT2", "V2Title")],
          ape: [apeText("TITLE", "ApeTitle")],
          id3v1: { title: "V1Title" },
        }),
      );
      try {
        file.setProperty("title", "");
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        const saved = file.getFileBuffer();

        expect(hasBytes(saved, "APETAGEX"), "empty APE tag removed").toBe(
          false,
        );
        expect(hasBytes(saved, "ApeTitle")).toBe(false);
        expect(id3v1AtEnd(saved)?.title, "ID3v1 kept").toStrictEqual("V1Title");
      } finally {
        file.dispose();
      }
    });

    // Baseline: with no delta the historical masks (AllTags + Duplicate) run.
    it(`[${backend}] a no-intent save keeps all three MPEG tags`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(file.getId3v2Frames("TIT2")).toHaveLength(1);
        expect(hasBytes(saved, "ApeArtist")).toBe(true);
        expect(id3v1AtEnd(saved)).toBeDefined();
      } finally {
        file.dispose();
      }
    });

    // RED at the base commit: the v1 -> v2 Duplicate fill recreated TIT2 from
    // the ID3v1 title. The v2 -> v1 half must still fill ID3v1's empty artist,
    // so the fix cannot simply skip the whole pass.
    it(`[${backend}] a raw TIT2 removal survives the default save with ID3v1 sync`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [textFrame("TIT2", "V2Title"), textFrame("TPE1", "V2Artist")],
          id3v1: { title: "V1Title" },
        }),
      );
      let saved: Uint8Array;
      try {
        file.removeId3v2Frames("TIT2");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(
          reopened.getId3v2Frames("TIT2"),
          "the raw removal is not recreated",
        ).toStrictEqual([]);
        expect(id3v1AtEnd(saved)).toStrictEqual({
          title: "V1Title",
          artist: "V2Artist",
          album: "",
          comment: "",
          genre: 255,
        });
      } finally {
        reopened.dispose();
      }
    });

    // Baseline: an explicit clear reaches the ID3v1 owner too, so the fill has
    // no source to resurrect. Guards "never overwrite an explicit delta".
    it(`[${backend}] an explicit title clear is not refilled from ID3v1`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [textFrame("TIT2", "V2Title")],
          id3v1: { title: "V1Title" },
        }),
      );
      try {
        file.setProperty("title", "");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(file.getId3v2Frames("TIT2")).toStrictEqual([]);
        // The delta cleared ID3v1's only field too, and an empty ID3v1 tag is
        // removed rather than refilled from ID3v2.
        expect(
          id3v1AtEnd(saved),
          "the emptied ID3v1 tag is removed",
        ).toBeUndefined();
      } finally {
        file.dispose();
      }
    });

    // RED at the base commit: ID3v1::Tag::render() always writes 28 comment
    // bytes + NUL + track, truncating the 30-byte v1.0 comment. The ID3v1
    // title already equals the written title, so the whole trailing block
    // must be byte-identical.
    it(`[${backend}] an untouched 30-byte ID3v1.0 comment survives an MPEG title save`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "OldTitle")],
        id3v1: { title: "NewTitle", comment30: COMMENT30 },
      });
      const before = trailingId3v1Block(seed);
      expect(
        before?.[125],
        "seed is v1.0 (no zero at the 29th comment byte)",
      ).not.toStrictEqual(0);
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperty("title", "NewTitle");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(file.tag().title, "the save is dirty").toStrictEqual("NewTitle");
        expect(trailingId3v1Block(saved)).toStrictEqual(before);
      } finally {
        file.dispose();
      }
    });

    // The bounded exception: when TRACKNUMBER IS in the delta, the v1.1
    // renderer owns the comment tail (28 comment bytes + NUL + track), so the
    // last two bytes of a v1.0 comment may change. This is the only case.
    it(`[${backend}] a track write renders ID3v1.1 over a v1.0 comment`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "V2Title")],
        id3v1: { title: "V1Title", comment30: COMMENT30 },
      });
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperty("trackNumber", "5");
        expect(file.save()).toStrictEqual(true);
        const block = trailingId3v1Block(file.getFileBuffer());
        expect(block?.slice(97, 125)).toStrictEqual(
          enc.encode(COMMENT30.slice(0, 28)),
        );
        expect(block?.[125], "v1.1 marker").toStrictEqual(0);
        expect(block?.[126], "track byte").toStrictEqual(5);
      } finally {
        file.dispose();
      }
    });

    // FLAC renders an existing ID3v1 block unconditionally
    // (flacfile.cpp:410-423), so the same truncation happens there.
    it(`[${backend}] an untouched 30-byte ID3v1.0 comment survives a FLAC title save`, async () => {
      const seed = await flacWithId3v10("V10Title", COMMENT30);
      const before = trailingId3v1Block(seed);
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperty("title", "V10Title");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(
          hasBytes(saved, "TITLE=V10Title"),
          "the Xiph title was written",
        ).toBe(true);
        expect(trailingId3v1Block(saved)).toStrictEqual(before);
      } finally {
        file.dispose();
      }
    });
  }
});

/**
 * Task 11: the public entry points. `clearTags()` must state the seven basic
 * fields as an explicit intent, not only the keys the read projection happens
 * to surface: COMMENT is deliberately absent from the secondary-tag fallback
 * merge, so an APEv2-only comment was invisible to the old enumeration and
 * survived the clear. The one-shot writers send only the caller's keys, so an
 * untouched field in a secondary tag is never fabricated from the read.
 *
 * A one-shot `TagInput` empty string is a literal empty value (`[""]`), not a
 * removal; `clearTags()` therefore always clears with `[]`.
 */
describe("public entry points (Task 11)", () => {
  const tempDirs: string[] = [];

  // The Simple API's Node default is WASI (selectWasmType: wasi + filesystem).
  // Pin and assert it, so this describe cannot pass vacuously on the other
  // backend.
  beforeAll(() => useSimpleBackend(false));

  afterAll(async () => {
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function tempMp3(bytes: Uint8Array): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "taglib-task11-"));
    tempDirs.push(dir);
    const path = join(dir, "song.mp3");
    await writeFile(path, bytes);
    return path;
  }

  /** Distinct payloads per physical tag, so a fabricated write is visible. */
  function entryPointSeed(): Mp3Seed {
    return {
      id3v2: [textFrame("TIT2", "V2Title"), textFrame("TPE1", "V2Artist")],
      ape: [
        apeText("COMMENT", "ApeHiddenComment"),
        apeItem("CUSTOM", new Uint8Array([9, 8, 7, 6]), APE_BINARY),
      ],
      id3v1: {
        title: "V1Title",
        artist: "V1Artist",
        album: "V1Album",
        comment: "V1Comment",
        genre: 17,
      },
    };
  }

  // RED at HEAD: the old clear enumerated properties() only, and the read
  // path cannot name the APEv2-only COMMENT (the secondary fallback merge
  // covers TITLE/ARTIST/ALBUM/GENRE), so the hidden comment survived the save.
  it("clearTags removes a comment only APEv2 carries", async () => {
    const seeded = await mp3With({
      id3v2: [textFrame("TIT2", "V2Title")],
      ape: [apeText("COMMENT", "ApeHiddenComment")],
    });

    const probe = await taglibs.wasi.open(seeded.slice());
    try {
      expect(
        probe.properties().comment,
        "the read surface cannot see the hidden comment",
      ).toBeUndefined();
    } finally {
      probe.dispose();
    }

    const cleared = await clearTags(seeded);
    expect(hasBytes(cleared, "ApeHiddenComment")).toBe(false);
    expect(hasBytes(cleared, "V2Title"), "the ID3v2 title is cleared").toBe(
      false,
    );

    const reopened = await taglibs.wasi.open(cleared);
    try {
      expect(reopened.properties().title).toBeUndefined();
      expect(reopened.properties().comment).toBeUndefined();
    } finally {
      reopened.dispose();
    }
  });

  // Baseline at HEAD: mergeTagUpdatesInto is already a delta, so a typed write
  // sends only the caller's key. Kept as the guard for the disk entry point.
  it("applyTagsToFile writes only the given field", async () => {
    const path = await tempMp3(await mp3With(entryPointSeed()));

    await applyTagsToFile(path, { title: "NewTitle" });

    const saved = new Uint8Array(await readFile(path));
    expect(hasBytes(saved, "NewTitle")).toBe(true);
    expect(hasBytes(saved, "V2Artist"), "ID3v2 artist untouched").toBe(true);
    expect(
      hasBytes(saved, "ApeHiddenComment"),
      "APEv2-only comment untouched",
    ).toBe(true);
    expect(hasBytes(saved, "CUSTOM"), "APE binary item untouched").toBe(true);
    expect(id3v1AtEnd(saved)).toStrictEqual({
      title: "NewTitle",
      artist: "V1Artist",
      album: "V1Album",
      comment: "V1Comment",
      genre: 17,
    });
  });

  // Baseline at HEAD for the typed channel (same delta fold); the raw channel
  // carries the clearing contract as `[]` and reaches every owning tag.
  it("writeTagsBatch writes only the given fields", async () => {
    const typedPath = await tempMp3(await mp3With(entryPointSeed()));
    const rawPath = await tempMp3(await mp3With(entryPointSeed()));

    const result = await writeTagsBatch([
      { path: typedPath, tags: { title: "BatchTitle" } },
      { path: rawPath, properties: { COMMENT: [] } },
    ]);
    expect(result.items.map((item) => item.status)).toStrictEqual(["ok", "ok"]);

    const typedSaved = new Uint8Array(await readFile(typedPath));
    expect(hasBytes(typedSaved, "BatchTitle")).toBe(true);
    expect(hasBytes(typedSaved, "V2Artist"), "ID3v2 artist untouched").toBe(
      true,
    );
    expect(hasBytes(typedSaved, "ApeHiddenComment")).toBe(true);
    expect(hasBytes(typedSaved, "CUSTOM")).toBe(true);

    const rawSaved = new Uint8Array(await readFile(rawPath));
    expect(
      hasBytes(rawSaved, "ApeHiddenComment"),
      "the raw [] clear reaches APEv2",
    ).toBe(false);
    expect(hasBytes(rawSaved, "V2Artist"), "unrelated ID3v2 frame").toBe(true);
    expect(hasBytes(rawSaved, "CUSTOM"), "APE binary item").toBe(true);
  });
});
