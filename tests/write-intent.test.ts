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
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { TagLib } from "../src/taglib.ts";
import {
  _setPlatformIOForTesting,
  getPlatformIO,
} from "../src/runtime/platform-io.ts";
import {
  applyTagsToFile,
  clearTags,
  writeTagsBatch,
} from "../src/simple/index.ts";
import { useSimpleBackend } from "./simple-backend.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { TEST_PICTURES } from "./test-utils.ts";
import { isMetadataError, MetadataError } from "../src/errors.ts";
import { mergeTagUpdates } from "../src/utils/tag-mapping-write.ts";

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
  track?: number;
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
  if (fields.track !== undefined) tag[126] = fields.track;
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

/**
 * The same, plus an unrelated global ARTIST carrying a language (`fra`) and a
 * FALSE default-language flag. TagLib's replace-style `setProperties` erases
 * every translated simple tag and rebuilds it without those qualifiers, so an
 * unrelated basic write must not go through it.
 */
function matroskaWithQualifiedArtist(): Uint8Array {
  const utf8 = (text: string) => ebmlElement(0x4487, enc.encode(text));
  const simpleTag = (name: string, text: string, extra: Uint8Array[] = []) =>
    ebmlElement(
      0x67c8,
      cat(ebmlElement(0x45a3, enc.encode(name)), utf8(text), ...extra),
    );
  const artist = simpleTag("ARTIST", "Alice", [
    ebmlElement(0x447a, enc.encode("fra")), // TagLanguage
    ebmlElement(0x4484, new Uint8Array([0])), // TagDefault = false
  ]);
  const title = simpleTag("TITLE", "Old Title");
  const tags = ebmlElement(0x1254c367, ebmlElement(0x7373, cat(artist, title)));
  return cat(matroskaAudio(), tags);
}

/** TXXX:description frame body (encoding 3 + desc NUL value). */
function txxxFrame(description: string, value: string): Uint8Array {
  return frame(
    "TXXX",
    cat(
      new Uint8Array([3]),
      enc.encode(description),
      new Uint8Array([0]),
      enc.encode(value),
    ),
  );
}

/** TIPL frame carrying [role, name] pairs. */
function tiplFrame(pairs: readonly (readonly [string, string])[]): Uint8Array {
  const fields = pairs.flatMap(([role, name]) => [role, name]);
  return frame("TIPL", cat(new Uint8Array([3]), enc.encode(fields.join("\0"))));
}

/** USLT frame: encoding + 3-byte language + description NUL + text. */
function usltFrame(
  language: string,
  description: string,
  text: string,
): Uint8Array {
  return frame(
    "USLT",
    cat(
      new Uint8Array([3]),
      enc.encode(language.padEnd(3, " ")),
      enc.encode(description),
      new Uint8Array([0]),
      enc.encode(text),
    ),
  );
}

/** The ID3v1 track byte (offset 126 of the trailing block), or undefined. */
function id3v1TrackAtEnd(bytes: Uint8Array): number | undefined {
  if (bytes.length < 128) return undefined;
  const tag = bytes.subarray(bytes.length - 128);
  if (dec.decode(tag.subarray(0, 3)) !== "TAG") return undefined;
  return tag[126];
}

/**
 * The DSDIFF fixture plus a root DIIN chunk (DITI title / DIAR artist). The
 * tag union reports DIIN's title/artist when ID3v2 is empty, which is the
 * shape that used to be materialized into ID3v2 by an unrelated album write.
 */
function dsdiffWithDiin(title: string, artist: string): Uint8Array {
  const base = new Uint8Array(dsdiffSeed);
  const chunk = (id: string, payload: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + payload.length + (payload.length & 1));
    out.set(enc.encode(id), 0);
    new DataView(out.buffer).setBigUint64(4, BigInt(payload.length));
    out.set(payload, 12);
    return out;
  };
  const text = (id: string, value: string): Uint8Array => {
    const encoded = enc.encode(value);
    const payload = new Uint8Array(4 + encoded.length);
    new DataView(payload.buffer).setUint32(0, encoded.length);
    payload.set(encoded, 4);
    return chunk(id, payload);
  };
  const diin = chunk("DIIN", cat(text("DITI", title), text("DIAR", artist)));
  const out = cat(base, diin);
  // FRM8's size field counts everything after the 12-byte header.
  new DataView(out.buffer).setBigUint64(4, BigInt(out.length - 12));
  return out;
}

/** A DSDIFF child chunk's payload (DITI/DIAR), or undefined when absent. */
function dsdiffChunk(bytes: Uint8Array, id: string): Uint8Array | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 0; at + 12 <= bytes.length; at++) {
    if (decLatin1.decode(bytes.subarray(at, at + 4)) !== id) continue;
    const size = Number(view.getBigUint64(at + 4));
    if (at + 12 + size > bytes.length) continue;
    return bytes.slice(at + 12, at + 12 + size);
  }
  return undefined;
}

/** The shipped FLAC with its Vorbis comment replaced by `fields`. */
async function flacWithCommentFields(
  fields: readonly (readonly [string, string])[],
): Promise<Uint8Array> {
  const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
  const vendor = enc.encode("taglib-wasm-test");
  const parts: Uint8Array[] = [
    le32(vendor.length),
    vendor,
    le32(fields.length),
  ];
  for (const [key, value] of fields) {
    const entry = enc.encode(`${key}=${value}`);
    parts.push(le32(entry.length), entry);
  }
  const comment = cat(...parts);
  const block = cat(
    new Uint8Array([
      4,
      (comment.length >> 16) & 0xff,
      (comment.length >> 8) & 0xff,
      comment.length & 0xff,
    ]),
    comment,
  );
  const blocks: Uint8Array[] = [];
  let at = 4;
  for (;;) {
    const header = flac[at];
    const length = (flac[at + 1] << 16) | (flac[at + 2] << 8) | flac[at + 3];
    if ((header & 0x7f) === 4) blocks.push(block);
    else blocks.push(flac.slice(at, at + 4 + length));
    at += 4 + length;
    if (header & 0x80) break;
  }
  blocks.forEach((entry, index) => {
    entry[0] = (entry[0] & 0x7f) | (index === blocks.length - 1 ? 0x80 : 0);
  });
  return cat(flac.subarray(0, 4), ...blocks, flac.subarray(at));
}

/**
 * The tagless TagLib WavPack fixture plus a trailing ID3v1 block. With only
 * ID3v1 on disk, WavPack::read() leaves the APE tag NULL (it creates one only
 * when no ID3v1 exists), which is the absent-owner shape the key preflight
 * must handle. `kiss-snippet.wv` carries an APE tag and would not exercise it.
 */
async function wavpackWithId3v1Only(): Promise<Uint8Array> {
  const wv = new Uint8Array(
    await readFile(resolve("lib/taglib/tests/data/click.wv")),
  );
  return cat(wv, id3v1Tag({ title: "V1Title", artist: "V1Artist", track: 9 }));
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
        expect(
          containsBytes(
            saved,
            apeItem("CUSTOM", new Uint8Array([9, 8, 7, 6]), APE_BINARY),
          ),
          "the APE binary item survives byte-for-byte",
        ).toBe(true);
        expect(
          hasBytes(saved, "ApeArtist"),
          "the cleared APE ARTIST is gone",
        ).toBe(false);
      } finally {
        file.dispose();
      }
    });

    // The scalar tag() setters are TagUnion::set* writes: they broadcast to
    // every union tag (property-map clears follow File::setProperties and
    // leave APEv2 alone; see tests/property-write-ownership.test.ts).
    it(`[${backend}] tag().setArtist("") clears an APEv2 artist`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        file.tag().setArtist("");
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

        // The snapshot reports the distinction on both backends. Both adapters
        // collect the write until save, so the raw-frame assertion runs after
        // the save below (an implementation consequence of §B3 step 1, not a
        // separately prescribed raw-read behavior).
        expect(emptyValue.properties().title).toStrictEqual([""]);
        expect(clear.properties().title).toBeUndefined();

        // The distinction must survive the save, not just the staged read.
        expect(emptyValue.save()).toStrictEqual(true);
        expect(clear.save()).toStrictEqual(true);
        const emptySaved = emptyValue.getFileBuffer().slice();
        const clearSaved = clear.getFileBuffer().slice();

        const valueReopened = await taglibs[backend].open(emptySaved);
        const clearReopened = await taglibs[backend].open(clearSaved);
        try {
          const valueFrames = valueReopened.getId3v2Frames("TIT2");
          expect(valueFrames, "the literal empty frame is saved").toHaveLength(
            1,
          );
          expect(textOf(valueFrames[0].data)).toStrictEqual("");
          expect(
            clearReopened.getId3v2Frames("TIT2"),
            "the clear removes the frame",
          ).toStrictEqual([]);
        } finally {
          valueReopened.dispose();
          clearReopened.dispose();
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

    // A typed clear is a TagUnion write, so it reaches FLAC's embedded ID3v2;
    // the described COMM must survive that clear physically. (A property clear
    // follows flacfile.cpp:158-160 and leaves the embedded tag alone.)
    it(`[${backend}] a typed FLAC clear reaches the embedded ID3v2 and keeps its described COMM`, async () => {
      const seed = await flacWithPrependedId3([
        textFrame("TPE1", "Id3 Artist"),
        describedCommFrame("iTunNORM", "00000NORM"),
      ]);
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setArtist("");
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
    it(`[${backend}] a typed ARTIST clear keeps a custom APE text item`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          ape: [
            apeText("ARTIST", "ApeArtist"),
            apeText("CUSTOMTEXT", "CustomValue"),
          ],
        }),
      );
      try {
        file.tag().setArtist("");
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
        // A typed clear is a TagUnion broadcast: APE's one multi-value item
        // is removed as a whole.
        cleared.tag().setArtist("");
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
        // A property multi-value write follows File::setProperties: the APE
        // tag is not in MPEG's subset, so its item is untouched.
        written.setProperties({ artist: ["X", "Y"] });
        expect(written.save()).toStrictEqual(true);
        const saved = written.getFileBuffer();
        expect(hasBytes(saved, "Bob")).toBe(true);
        expect(hasBytes(saved, "Bea")).toBe(true);
        expect(
          containsBytes(saved, apeText("ARTIST", "X\0Y")),
          "no APE item fabricated",
        ).toBe(false);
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
        // The targeted mutation leaves the unrelated raw attribute exactly
        // as written ("Author"); the old replace-style path upper-cased it to
        // "AUTHOR" as a side effect of re-writing the property map.
        expect(
          hasUtf16le(saved, "Author"),
          "the unrelated attribute keeps its original spelling",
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

    // Both backends: the no-Xiph-block reconciliation must keep the described
    // COMM out of Xiph. The fixture runs through the loop backend so the
    // Emscripten half can actually fail.
    it(`[${backend}] a FLAC without a Xiph block does not leak a described COMM`, async () => {
      const seed = await flacWithoutXiph([
        textFrame("TPE1", "Id3 Artist"),
        describedCommFrame("iTunNORM", "00000NORM"),
      ]);
      const file = await taglibs[backend].open(seed);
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

      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().comment).toBeUndefined();
        expect(reopened.properties().title).toStrictEqual(["Keep"]);
        expect(reopened.properties().artist).toStrictEqual(["Id3 Artist"]);
      } finally {
        reopened.dispose();
      }
    });

    // §B7: on a FLAC with no on-disk Xiph block, TagLib's save-time duplicate
    // pass copies the merged SCALARS into the new comment. A raw number that
    // parses to 0 ("A1") makes the pass call Xiph setTrack(0), deleting the
    // pair value the delta just wrote, and a total-only write makes it invent
    // a TRACKNUMBER from the secondary ID3v2. The intended pair state must be
    // captured before the first save and restored after the duplicate, on both
    // backends, without letting the described COMM leak into a plain COMMENT.
    it(`[${backend}] a FLAC without a Xiph block restores the intended pair state`, async () => {
      const seed = await flacWithoutXiph([
        textFrame("TRCK", "7/12"),
        describedCommFrame("iTunNORM", "00000NORM"),
      ]);

      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ TRACKNUMBER: ["A1"], TRACKTOTAL: ["15"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        hasBytes(saved, "TRACKNUMBER=A1"),
        "the written nonnumeric number survives the duplicate pass",
      ).toBe(true);
      expect(
        hasBytes(saved, "TRACKTOTAL=15"),
        "the independent total survives the duplicate pass",
      ).toBe(true);
      expect(hasBytes(saved, "COMMENT="), "no leaked Xiph comment").toBe(false);
      expect(hasBytes(saved, "00000NORM"), "described COMM survives").toBe(
        true,
      );

      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().trackNumber).toStrictEqual(["A1"]);
        expect(reopened.properties().totalTracks).toStrictEqual(["15"]);
        expect(reopened.properties().comment).toBeUndefined();
      } finally {
        reopened.dispose();
      }

      // Intended absence: a total-only write writes the total and must not
      // fabricate a Xiph numerator from the embedded ID3v2 TRCK.
      const totalOnly = await taglibs[backend].open(seed);
      let totalSaved: Uint8Array;
      try {
        totalOnly.setProperties({ totalTracks: ["15"] });
        expect(totalOnly.save()).toStrictEqual(true);
        totalSaved = totalOnly.getFileBuffer();
      } finally {
        totalOnly.dispose();
      }
      expect(
        hasBytes(totalSaved, "TRACKNUMBER="),
        "a total-only write never duplicates a numerator into Xiph",
      ).toBe(false);
      expect(hasBytes(totalSaved, "TRACKTOTAL=15")).toBe(true);

      const totalReopened = await taglibs[backend].open(totalSaved);
      try {
        expect(totalReopened.properties().totalTracks).toStrictEqual(["15"]);
        expect(totalReopened.properties().comment).toBeUndefined();
      } finally {
        totalReopened.dispose();
      }
    });

    // A literal DATE that narrows to zero ("0") is deleted by TagLib's
    // duplicate pass (Xiph::setYear(0) removes DATE), and a secondary year
    // can replace it (Tag::duplicate copies the union year). The intended
    // physical representation must survive both.
    it(`[${backend}] a FLAC without a Xiph block keeps a literal DATE value`, async () => {
      for (const [label, seed, literal] of [
        ["zero", await flacWithoutXiph([]), "0"],
        [
          "unrepresentable",
          await flacWithoutXiph([textFrame("TDRC", "1999")]),
          "unknown",
        ],
      ] as const) {
        const file = await taglibs[backend].open(seed);
        let saved: Uint8Array;
        try {
          file.setProperty("DATE", literal);
          expect(file.save(), `${label}: save`).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        expect(
          hasBytes(saved, `DATE=${literal}`),
          `${label}: the literal DATE is written verbatim`,
        ).toBe(true);
        const reopened = await taglibs[backend].open(saved);
        try {
          expect(
            reopened.properties().date,
            `${label}: the literal DATE survives the duplicate pass`,
          ).toStrictEqual([literal]);
        } finally {
          reopened.dispose();
        }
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
 * The FLAC no-Xiph reconciliation is ONE render pipeline shared by the three
 * native save routes: WASI path (`write_to_path`), WASI buffer
 * (`write_to_buffer`) and Embind (the in-memory save). Both the non-pair leak
 * removal and the §B7 pair capture/restore must behave identically on all
 * three, so a change to one route cannot silently diverge.
 */
describe("one FLAC no-Xiph render pipeline across the three save routes", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "taglib-routes-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function routeBytes(
    route: "wasi-path" | "wasi-buffer" | "embind",
    seed: Uint8Array,
    apply: (file: {
      setProperties(values: Record<string, string[]>): void;
    }) => void,
    name: string,
  ): Promise<Uint8Array> {
    if (route === "wasi-path") {
      const path = join(dir, name);
      await writeFile(path, seed);
      const file = await taglibs.wasi.open(path);
      try {
        apply(file);
        expect(file.save()).toStrictEqual(true);
      } finally {
        file.dispose();
      }
      return new Uint8Array(await readFile(path));
    }
    const taglib = route === "embind" ? taglibs.emscripten : taglibs.wasi;
    const file = await taglib.open(seed.slice());
    try {
      apply(file);
      expect(file.save()).toStrictEqual(true);
      return file.getFileBuffer();
    } finally {
      file.dispose();
    }
  }

  async function physicalView(bytes: Uint8Array) {
    const reopened = await taglibs.wasi.open(bytes);
    try {
      const props = reopened.properties();
      return {
        trackNumber: props.trackNumber ?? [],
        totalTracks: props.totalTracks ?? [],
        comment: props.comment,
        artist: props.artist ?? [],
      };
    } finally {
      reopened.dispose();
    }
  }

  const ROUTES = ["wasi-path", "wasi-buffer", "embind"] as const;

  it("restores the intended pair state and drops the leak on every route", async () => {
    const seed = await flacWithoutXiph([
      textFrame("TRCK", "7/12"),
      textFrame("TPE1", "Id3 Artist"),
      describedCommFrame("iTunNORM", "00000NORM"),
    ]);
    const outputs: { route: string; bytes: Uint8Array }[] = [];
    for (const route of ROUTES) {
      const bytes = await routeBytes(
        route,
        seed,
        (file) =>
          file.setProperties({ TRACKNUMBER: ["A1"], TRACKTOTAL: ["15"] }),
        `pair-${route}.flac`,
      );
      expect(hasBytes(bytes, "TRACKNUMBER=A1"), route).toBe(true);
      expect(hasBytes(bytes, "TRACKTOTAL=15"), route).toBe(true);
      expect(hasBytes(bytes, "COMMENT="), `${route}: no leaked comment`).toBe(
        false,
      );
      expect(hasBytes(bytes, "00000NORM"), `${route}: COMM survives`).toBe(
        true,
      );
      outputs.push({ route, bytes });
    }
    const expected = await physicalView(outputs[0].bytes);
    expect(expected).toStrictEqual({
      trackNumber: ["A1"],
      totalTracks: ["15"],
      comment: undefined,
      artist: ["Id3 Artist"],
    });
    for (const output of outputs.slice(1)) {
      expect(await physicalView(output.bytes), output.route).toStrictEqual(
        expected,
      );
    }
  });

  it("preserves the v1.0 comment region identically on every route", async () => {
    const comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
    const seed = await mp3With({
      id3v2: [textFrame("TIT2", "OldTitle")],
      id3v1: { title: "OldTitle", comment30 },
    });
    const region = (bytes: Uint8Array): Uint8Array => {
      const block = bytes.subarray(bytes.length - 128);
      expect(dec.decode(block.subarray(0, 3)), "trailing ID3v1 tag").toBe(
        "TAG",
      );
      return block.slice(97, 127);
    };
    const expected = region(seed);
    for (const route of ROUTES) {
      const bytes = await routeBytes(
        route,
        seed,
        (file) =>
          file.setProperties({ TITLE: ["NewTitle"], TRACKTOTAL: ["15"] }),
        `id3v1-${route}.mp3`,
      );
      expect(region(bytes), route).toStrictEqual(expected);
    }
  });

  it("restores intended pair absence identically on every route", async () => {
    const seed = await flacWithoutXiph([
      textFrame("TRCK", "7/12"),
      describedCommFrame("iTunNORM", "00000NORM"),
    ]);
    for (const route of ROUTES) {
      const bytes = await routeBytes(
        route,
        seed,
        (file) => file.setProperties({ totalTracks: ["15"] }),
        `total-${route}.flac`,
      );
      expect(
        hasBytes(bytes, "TRACKNUMBER="),
        `${route}: no invented numerator`,
      ).toBe(false);
      expect(hasBytes(bytes, "TRACKTOTAL=15"), route).toBe(true);
      expect(hasBytes(bytes, "COMMENT="), `${route}: no leaked comment`).toBe(
        false,
      );
      const view = await physicalView(bytes);
      expect(view.totalTracks, route).toStrictEqual(["15"]);
      // The new Xiph block shadows the embedded ID3v2 tag on read, so the
      // intended Xiph absence is what the surface reports.
      expect(view.trackNumber, route).toStrictEqual([]);
      expect(view.comment, route).toBeUndefined();
    }
  });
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
        // A typed clear broadcasts to the APE tag, so the APE-dirty save mask
        // is exercised under a non-default id3v1 mode.
        file.tag().setArtist("");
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
        file.tag().setArtist("");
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
          file.tag().setArtist("NewArtist");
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
        file.tag().setTitle("");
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

    // §B6/review Critical 6: comment protection follows the PHYSICAL ID3v1
    // mutations. A total-only pair write is not a track mutation, so the
    // untouched v1.0 comment region must come back byte-for-byte even though
    // the title makes the tag dirty.
    it(`[${backend}] a total-only pair write preserves the v1.0 comment region`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "OldTitle")],
        id3v1: { title: "OldTitle", comment30: COMMENT30 },
      });
      const before = trailingId3v1Block(seed);
      expect(before?.[125], "seed is v1.0").not.toStrictEqual(0);
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperties({ TITLE: ["NewTitle"], TRACKTOTAL: ["15"] });
        expect(file.save()).toStrictEqual(true);
        const block = trailingId3v1Block(file.getFileBuffer());
        expect(
          block?.slice(97, 127),
          "the full comment region survives",
        ).toStrictEqual(before?.slice(97, 127));
        expect(block?.slice(3, 11)).toStrictEqual(enc.encode("NewTitle"));
      } finally {
        file.dispose();
      }
    });

    // A multi-value logical COMMENT is deliberately excluded from the ID3v1
    // owner (one value per fixed field), so it is not a physical comment
    // mutation and must not disable the restore either.
    it(`[${backend}] an excluded multi-value comment preserves the v1.0 region`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "OldTitle")],
        id3v1: { title: "OldTitle", comment30: COMMENT30 },
      });
      const before = trailingId3v1Block(seed);
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperties({
          TITLE: ["NewTitle"],
          COMMENT: ["A", "B"],
          TRACKTOTAL: ["15"],
        });
        expect(file.save()).toStrictEqual(true);
        const block = trailingId3v1Block(file.getFileBuffer());
        expect(
          block?.slice(97, 127),
          "the full comment region survives",
        ).toStrictEqual(before?.slice(97, 127));
      } finally {
        file.dispose();
      }
    });

    // A raw ID3v2 TRCK removal is not an ID3v1 track mutation (the raw frame
    // channel never reaches ID3v1), so it must not disable the restore.
    it(`[${backend}] a raw TRCK removal preserves the v1.0 region`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "OldTitle"), textFrame("TRCK", "3/12")],
        id3v1: { title: "OldTitle", comment30: COMMENT30 },
      });
      const before = trailingId3v1Block(seed);
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.removeId3v2Frames("TRCK");
        file.setProperty("title", "NewTitle");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(file.getId3v2Frames("TRCK")).toStrictEqual([]);
        const block = trailingId3v1Block(saved);
        expect(
          block?.slice(97, 127),
          "the full comment region survives",
        ).toStrictEqual(before?.slice(97, 127));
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

  // Model A: clearTags() is a property write ([] per key), so it follows the
  // format's File::setProperties subset. An APEv2-only COMMENT is outside
  // MPEG's subset and survives; the scalar tag() setter is the way to clear it.
  it("clearTags leaves a comment only APEv2 carries", async () => {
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
    expect(hasBytes(cleared, "ApeHiddenComment")).toBe(true);
    expect(hasBytes(cleared, "V2Title"), "the ID3v2 title is cleared").toBe(
      false,
    );

    const reopened = await taglibs.wasi.open(cleared);
    try {
      expect(reopened.tag().comment).toStrictEqual("ApeHiddenComment");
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
    expect(
      containsBytes(
        saved,
        apeItem("CUSTOM", new Uint8Array([9, 8, 7, 6]), APE_BINARY),
      ),
      "the APE binary item is byte-identical",
    ).toBe(true);
    expect(id3v1AtEnd(saved)).toStrictEqual({
      title: "NewTitle",
      artist: "V1Artist",
      album: "V1Album",
      comment: "V1Comment",
      genre: 17,
    });
  });

  // The raw channel (`properties`) is a property-map write: `[]` follows the
  // format's File::setProperties subset, so an APEv2-only value survives.
  it("writeTagsBatch writes only the given fields", async () => {
    const typedPath = await tempMp3(await mp3With(entryPointSeed()));
    const rawPath = await tempMp3(await mp3With(entryPointSeed()));

    const result = await writeTagsBatch([
      { path: typedPath, tags: { title: "BatchTitle" } },
      { path: rawPath, properties: { COMMENT: [] } },
    ]);
    expect(result.items.map((item) => item.status)).toStrictEqual(["ok", "ok"]);

    const binaryItem = apeItem(
      "CUSTOM",
      new Uint8Array([9, 8, 7, 6]),
      APE_BINARY,
    );
    const typedSaved = new Uint8Array(await readFile(typedPath));
    expect(hasBytes(typedSaved, "BatchTitle")).toBe(true);
    expect(hasBytes(typedSaved, "V2Artist"), "ID3v2 artist untouched").toBe(
      true,
    );
    expect(hasBytes(typedSaved, "ApeHiddenComment")).toBe(true);
    expect(containsBytes(typedSaved, binaryItem)).toBe(true);

    const rawSaved = new Uint8Array(await readFile(rawPath));
    expect(
      hasBytes(rawSaved, "ApeHiddenComment"),
      "the raw [] clear leaves APEv2 alone",
    ).toBe(true);
    expect(hasBytes(rawSaved, "V2Artist"), "unrelated ID3v2 frame").toBe(true);
    expect(containsBytes(rawSaved, binaryItem), "APE binary item").toBe(true);
  });
});

/**
 * Adversarial-review regressions (2026-12-12). Each case is RED against the
 * reviewed tip's committed binaries: the mechanism is a physical write the
 * delta must not perform (or a write it must perform), asserted on saved bytes,
 * not on a projection.
 */
describe("review regressions", () => {
  for (const backend of BACKENDS) {
    // #1: the ID3v1 comment restore used to identify a surviving block only by
    // a trailing `TAG`, so a stripped tag could make it overwrite an APE
    // payload. The APE tag must stay byte-identical.
    it(`[${backend}] an ID3v1 strip never rewrites a coincidental trailing TAG`, async () => {
      const payload = new Uint8Array(120).fill(0x58); // 'X'
      // After the 128-byte ID3v1 block is stripped, EOF-128 lands on
      // payload[valueLength - 96] for a one-item, footer-only APE tag.
      payload.set(enc.encode("TAG"), payload.length - 96);
      const ape = apeItem("CUSTOM", payload, APE_BINARY);
      const file = await taglibs[backend].open(
        await mp3With({
          ape: [ape],
          id3v1: { title: "V1Title", artist: "V1Artist" },
        }),
      );
      try {
        // A dirty save that does not touch COMMENT/TRACKNUMBER is the only
        // shape that runs the ID3v1 comment restore.
        file.setProperty("compilation", "1");
        expect(file.save({ id3v1: "remove" })).toStrictEqual(true);
        const saved = file.getFileBuffer();
        const apeTag = apev2Tag([ape]);
        expect(
          saved.subarray(saved.length - apeTag.length),
          "the file ends with the byte-identical APEv2 tag (ID3v1 stripped, no restore)",
        ).toStrictEqual(apeTag);
      } finally {
        file.dispose();
      }
    });

    // #2: a total-only edit must change each pair's total, never copy the
    // merged projection's numerator into a secondary owner or ID3v1.
    it(`[${backend}] a total-only write preserves each owner's own number`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TRCK", "3/12")],
        ape: [apeText("TRACK", "7")],
        id3v1: { title: "V1Title", track: 9 },
      });
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ totalTracks: ["15"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
        expect(textFrameValue(file.getId3v2Frames(), "TRCK")).toStrictEqual(
          "3/15",
        );
      } finally {
        file.dispose();
      }
      expect(
        containsBytes(saved, apeText("TRACK", "7")),
        "the APE number keeps its own numerator",
      ).toBe(true);
      expect(
        containsBytes(saved, apeText("TRACKTOTAL", "15")),
        "a property total never reaches APE",
      ).toBe(false);
      expect(
        id3v1TrackAtEnd(saved),
        "the ID3v1 track is untouched",
      ).toStrictEqual(9);
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().trackNumber).toStrictEqual(["3/15"]);
        expect(reopened.properties().totalTracks).toBeUndefined();
      } finally {
        reopened.dispose();
      }
    });

    // #3: "is the target empty" must be decided from every physical
    // representation, never from the scalar getter (which reads only the first
    // frame) and never by invoking an empty-source setter.
    it(`[${backend}] a title-only edit keeps a nonempty duplicate frame`, async () => {
      const seed = await mp3With({
        id3v2: [
          textFrame("TIT2", "OldTitle"),
          frame("TPE1", new Uint8Array([3])), // present, empty text
          textFrame("TPE1", "Alice"),
        ],
      });
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        file.tag().setTitle("NewTitle");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(
          reopened.getId3v2Frames("TPE1").map((entry) => textOf(entry.data)),
          "both physical frames survive (the empty one and the real one)",
        ).toStrictEqual(["", "Alice"]);
      } finally {
        reopened.dispose();
      }
    });

    // #6: Embind applies stripId3Tags() immediately, so hasID3vNTag() (an
    // on-disk location) must not resurrect a stripped owner in the plan. The
    // WASI half is a BASELINE: its strip is a save-time directive applied after
    // the delta, so it cannot fail for the Embind planning defect.
    it(`[${backend}] a FLAC ID3 strip followed by a title edit saves`, async () => {
      const seed = await flacWithPrependedId3([
        textFrame("TPE1", "Id3 Artist"),
      ]);
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.stripId3Tags({ v1: false, v2: true });
        file.tag().setTitle("After Strip");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().title).toStrictEqual(["After Strip"]);
        expect(reopened.hasId3Tags()).toStrictEqual({ v1: false, v2: false });
      } finally {
        reopened.dispose();
      }
    });

    // #8: a replace-style single-tag write drops per-tag qualifiers from the
    // unrelated tags. Matroska's language/default flag must survive.
    it(`[${backend}] a Matroska title edit keeps an unrelated artist's language`, async () => {
      const file = await taglibs[backend].open(matroskaWithQualifiedArtist());
      try {
        file.setProperty("title", "New Title");
        expect(file.save()).toStrictEqual(true);
        const saved = file.getFileBuffer();
        expect(hasBytes(saved, "fra"), "the language survives").toBe(true);
        expect(
          containsBytes(saved, new Uint8Array([0x44, 0x84, 0x81, 0x00])),
          "the FALSE default-language flag survives",
        ).toBe(true);
        expect(hasBytes(saved, "New Title")).toBe(true);
        expect(hasBytes(saved, "Old Title"), "the old title is gone").toBe(
          false,
        );
      } finally {
        file.dispose();
      }
    });

    // #9: DSDIFF's tag() is a union; the union projection must never be fed to
    // ID3v2::setProperties. A DIIN-only title/artist must not materialize in
    // ID3v2 when another field is edited.
    it(`[${backend}] a DSDIFF album edit does not materialize DIIN title/artist`, async () => {
      const seed = dsdiffWithDiin("Diin Title", "Diin Artist");
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        expect(file.properties().title).toStrictEqual(["Diin Title"]);
        file.setProperty("album", "New Album");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      expect(hasBytes(saved, "TIT2"), "no ID3v2 TIT2 materialized").toBe(false);
      expect(hasBytes(saved, "TPE1"), "no ID3v2 TPE1 materialized").toBe(false);
      const reopened = await taglibs[backend].open(saved);
      try {
        // The album write created ID3v2, now the union's first non-empty tag:
        // properties() is that tag's own map, while tag() projects DIIN's
        // title/artist per tag (taglib-kabx).
        expect(reopened.properties().title).toBeUndefined();
        expect(reopened.properties().artist).toBeUndefined();
        expect(reopened.properties().album).toStrictEqual(["New Album"]);
        expect(reopened.tag().title).toStrictEqual("Diin Title");
        expect(reopened.tag().artist).toStrictEqual("Diin Artist");
      } finally {
        reopened.dispose();
      }
    });

    // #9 (second half): clearing the last ID3v2 title must not expose a stale
    // DIIN title again.
    it(`[${backend}] clearing a DIIN-only title clears it everywhere`, async () => {
      const file = await taglibs[backend].open(
        dsdiffWithDiin("Diin Title", "Diin Artist"),
      );
      let saved: Uint8Array;
      try {
        // DIIN is outside DSDIFF's property-write subset, so a clear reaches
        // it through the scalar setter (TagUnion::setTitle) only.
        file.tag().setTitle("");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        // DIIN's own map always emits TITLE/ARTIST; a cleared DITI is the
        // present-but-empty value ([""]), not a missing key. The scalar
        // surface is where the clear is observable as "".
        expect(reopened.properties().title).toStrictEqual([""]);
        expect(reopened.properties().artist).toStrictEqual(["Diin Artist"]);
        expect(reopened.tag().title).toStrictEqual("");
      } finally {
        reopened.dispose();
      }
    });

    // #10: hasID3v2Tag() reports the ORIGINAL on-disk location. A raw removal
    // must target the in-memory tag the typed write populated.
    it(`[${backend}] a raw TIT2 removal works on an MP3 that had no ID3v2 tag`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v1: { title: "V1Title" } }),
      );
      let saved: Uint8Array;
      try {
        file.tag().setTitle("TypedTitle");
        file.removeId3v2Frames("TIT2");
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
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

    // #10 (second half): the same removal issued BEFORE the typed write must
    // also keep TIT2 absent on both backends.
    it(`[${backend}] a raw TIT2 removal precedes a typed title on both backends`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v1: { title: "V1Title" } }),
      );
      let saved: Uint8Array;
      try {
        file.removeId3v2Frames("TIT2");
        file.tag().setTitle("TypedTitle");
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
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

    // #11: suppression is per physical frame, not per logical key. A pending
    // raw TIT2 must not leave an obsolete TXXX:TITLE behind. The WASI half is
    // a BASELINE: it already replays raw operations last at save.
    it(`[${backend}] a pending raw TIT2 removes every typed title frame`, async () => {
      const RAW_TITLE = new Uint8Array([3, 0x52, 0x41, 0x57]);
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [textFrame("TIT2", "Old"), txxxFrame("TITLE", "OldTxxx")],
        }),
      );
      let saved: Uint8Array;
      try {
        file.setId3v2Frames("TIT2", [RAW_TITLE]);
        file.setProperty("title", "Typed");
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.getId3v2Frames("TIT2")[0]?.data).toStrictEqual(
          RAW_TITLE,
        );
        expect(
          reopened.getId3v2Frames("TXXX"),
          "the typed TXXX:TITLE representation is gone",
        ).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    });

    // #14: an explicit denominator clear is part of the same intent as the
    // bare number; a pending total must not re-fold into it.
    it(`[${backend}] setTrack(5, 0) clears a pending distinct total`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v2: [textFrame("TRCK", "3/12")] }),
      );
      try {
        file.setProperty("totalTracks", "15");
        file.tag().setTrack(5, 0);
        expect(file.save()).toStrictEqual(true);
        expect(file.properties().trackNumber).toStrictEqual(["5"]);
        expect(file.properties().totalTracks).toBeUndefined();
        expect(textFrameValue(file.getId3v2Frames(), "TRCK")).toStrictEqual(
          "5",
        );
      } finally {
        file.dispose();
      }
    });

    // #14 (second half): clearing the number clears the sibling total on a
    // format that stores it as an independent field (FLAC TRACKTOTAL).
    it(`[${backend}] a FLAC track-number clear removes the separate total`, async () => {
      const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const seeded = await taglibs[backend].open(flac.slice());
      let seedBytes: Uint8Array;
      try {
        seeded.setProperties({ trackNumber: ["3"], totalTracks: ["12"] });
        expect(seeded.save()).toStrictEqual(true);
        seedBytes = seeded.getFileBuffer().slice();
      } finally {
        seeded.dispose();
      }
      const file = await taglibs[backend].open(seedBytes.slice());
      try {
        file.setProperty("trackNumber", "");
        expect(file.save()).toStrictEqual(true);
        expect(file.properties().trackNumber).toBeUndefined();
        expect(file.properties().totalTracks).toBeUndefined();
      } finally {
        file.dispose();
      }
    });

    // #15: a grouped-frame member is replaced once across the matching frame
    // set; later frames lose the target member but keep their siblings.
    it(`[${backend}] repeated grouped-frame members are replaced once`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [
            tiplFrame([
              ["PRODUCER", "Alice"],
              ["ENGINEER", "Bob"],
            ]),
            tiplFrame([
              ["PRODUCER", "Carol"],
              ["MIX", "Dan"],
            ]),
          ],
        }),
      );
      let saved: Uint8Array;
      try {
        file.setProperties({ PRODUCER: ["New"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.getProperty("PRODUCER")).toStrictEqual(["New"]);
        const frames = reopened.getId3v2Frames("TIPL");
        const roles = frames.map((entry) =>
          textOf(entry.data)
            .split("\u0000")
            .filter((_, index) => index % 2 === 0),
        );
        const producers = roles.flat().filter((role) => role === "PRODUCER");
        expect(
          producers,
          "one PRODUCER member across the frame set",
        ).toHaveLength(1);
        expect(
          frames.map((entry) => textOf(entry.data)).join("\u0000"),
        ).toContain("ENGINEER");
      } finally {
        reopened.dispose();
      }
    });

    // #16: `_`+lowercase names are write-time directives; an uppercase
    // `_FOO` is a legitimate user property and must round-trip.
    it(`[${backend}] an uppercase underscore property round-trips`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      let saved: Uint8Array;
      try {
        file.setProperty("_FOO", "user-value");
        expect(file.properties()._FOO).toStrictEqual(["user-value"]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.getProperty("_FOO")).toStrictEqual(["user-value"]);
      } finally {
        reopened.dispose();
      }
    });
  }

  // #16 (second half): the reserved directive is not a property, and a public
  // write of one is rejected instead of silently discarded.
  for (const backend of BACKENDS) {
    it(`[${backend}] reserved control keys are invisible and unwritable`, async () => {
      const file = await taglibs[backend].open(await mp3With(fullSeed()));
      try {
        file.setProperty("title", "Changed");
        expect(
          Object.hasOwn(file.properties(), "_delta"),
          "the wire directive is not a property",
        ).toBe(false);
        expect(() => file.setProperty("_delta", "user")).toThrow();
      } finally {
        file.dispose();
      }
    });
  }

  // #5 (first half): a rejected delta must not partially mutate the handles.
  // The fixture is a REAL null-owner shape: WavPack with only ID3v1 on disk
  // keeps APETag() null (click.wv has no ID3v1, so read() fabricated an APE
  // tag and the old guard could not exercise the absent-owner path).
  // WASI applies at save, so its failure point is the save itself.
  it(`a delta rejected by preflight mutates nothing [wasi]`, async () => {
    const wv = await wavpackWithId3v1Only();
    const file = await taglibs.wasi.open(wv.slice());
    try {
      file.setProperties({ title: ["Changed"], X: ["invalid"] });
      // A buffer-mode save reports failure through its return value.
      expect(file.save(), "the rejected delta fails the save").toBe(false);
    } finally {
      file.dispose();
    }
    const reopened = await taglibs.wasi.open(wv.slice());
    try {
      expect(reopened.properties().title).not.toStrictEqual(["Changed"]);
      expect(reopened.getProperty("X")).toBeUndefined();
    } finally {
      reopened.dispose();
    }
  });

  // #5 (first half, Embind): the rev-3 model collects the whole operation and
  // rejects at the SAVE (design §B3 step 3), so the setter stages and a failed
  // save leaves the persisted file untouched.
  it("[emscripten] a rejected delta leaves the null-owner WavPack untouched", async () => {
    const wv = await wavpackWithId3v1Only();
    const file = await taglibs.emscripten.open(wv.slice());
    try {
      file.setProperties({ title: ["Changed"], X: ["invalid"] });
      expectWriteCode(() => file.save(), "NO_WRITABLE_OWNER");
      expect(
        file.getFileBuffer(),
        "the rejected save wrote nothing",
      ).toStrictEqual(wv);
      // The native rejection leaves the collected operation in the staged
      // overlay. §B3 step 3 expressly scopes that retention guarantee to
      // operations containing pair intent; for this non-pair-only delta it is
      // the adapter's common staging rule. The persisted file is untouched.
      expect(file.getProperty("X")).toStrictEqual(["invalid"]);
    } finally {
      file.dispose();
    }
    const reopened = await taglibs.emscripten.open(wv.slice());
    try {
      expect(reopened.properties().title).toStrictEqual(["V1Title"]);
      expect(reopened.getProperty("X")).toBeUndefined();
    } finally {
      reopened.dispose();
    }
  });

  // #5 (second/third parts, Embind): the whole operation is preflighted at the
  // save, so a collision can never leave a partial mutation or destination.
  it("[emscripten] a rejected delta leaves no partial mutation or written record", async () => {
    const seed = await mp3With({
      id3v2: [textFrame("TIT2", "Original")],
      ape: [apeItem("ARTIST", new Uint8Array([1, 2, 3]), APE_BINARY)],
    });
    const dir = await mkdtemp(join(tmpdir(), "taglib-review-"));
    const src = join(dir, "seed.mp3");
    const out = join(dir, "out.mp3");
    await writeFile(src, seed);
    try {
      const file = await taglibs.emscripten.open(src, {
        partial: true,
        maxHeaderSize: 10 * 1024,
        maxFooterSize: 5 * 1024,
      });
      try {
        file.tag().setTitle("Changed");
        file.tag().setArtist("X");
        await expect(file.saveToFile(out)).rejects.toThrow(/BINARY_COLLISION/);
        expect(
          await readFile(out).catch(() => undefined),
          "a preflight rejection never writes the destination",
        ).toBeUndefined();
      } finally {
        file.dispose();
      }
      // The source is untouched as well.
      const source = new Uint8Array(await readFile(src));
      expect(hasBytes(source, "Changed"), "no rejected title").toBe(false);
      expect(
        containsBytes(
          source,
          apeItem("ARTIST", new Uint8Array([1, 2, 3]), APE_BINARY),
        ),
        "the binary collision target is intact",
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // #12: a save-as rebuild must replay lyrics only from the written record.
  // The explicit clear on a partial load is the discriminator: the old
  // registry copy skipped an empty list from an incomplete source, so the
  // original lyrics survived. An untouched lyric is absent from the written
  // record and the fresh handle keeps it.
  it("[emscripten] a partial-load untouched lyric survives a title save", async () => {
    const base = await mp3With({ id3v2: [textFrame("TIT2", "Title")] });
    const seeded = await taglibs.emscripten.open(base.slice());
    let seedBytes: Uint8Array;
    try {
      seeded.setLyrics([{ text: "Some lyrics" }]);
      expect(seeded.save()).toStrictEqual(true);
      seedBytes = seeded.getFileBuffer().slice();
    } finally {
      seeded.dispose();
    }
    const dir = await mkdtemp(join(tmpdir(), "taglib-review-"));
    const src = join(dir, "seed.mp3");
    const out = join(dir, "out.mp3");
    await writeFile(src, seedBytes);
    try {
      const file = await taglibs.emscripten.open(src, {
        partial: true,
        maxHeaderSize: 10 * 1024,
        maxFooterSize: 5 * 1024,
      });
      try {
        file.setProperty("title", "New Title");
        await file.saveToFile(out);
      } finally {
        file.dispose();
      }
      const reopened = await taglibs.emscripten.open(
        new Uint8Array(await readFile(out)),
      );
      try {
        expect(reopened.getLyrics().map((lyric) => lyric.text)).toStrictEqual([
          "Some lyrics",
        ]);
      } finally {
        reopened.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[emscripten] a partial-load lyrics clear is replayed", async () => {
    const seed = await mp3With({
      id3v2: [textFrame("TIT2", "Title"), usltFrame("eng", "", "Some lyrics")],
    });
    const dir = await mkdtemp(join(tmpdir(), "taglib-review-"));
    const src = join(dir, "seed.mp3");
    const out = join(dir, "out.mp3");
    await writeFile(src, seed);
    try {
      const file = await taglibs.emscripten.open(src, {
        partial: true,
        maxHeaderSize: 10 * 1024,
        maxFooterSize: 5 * 1024,
      });
      try {
        file.setLyrics([]);
        await file.saveToFile(out);
      } finally {
        file.dispose();
      }
      const reopened = await taglibs.emscripten.open(
        new Uint8Array(await readFile(out)),
      );
      try {
        expect(reopened.getLyrics()).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // #13: a projection-derived deletion must not reach an independent tag. A
  // raw COMM removal must not clear the hidden APE COMMENT.
  it("[emscripten] a partial-load raw COMM removal keeps the APE comment", async () => {
    const seed = await mp3With({
      id3v2: [
        textFrame("TIT2", "Title"),
        frame("COMM", cat(new Uint8Array([3]), enc.encode("eng\0Basic"))),
      ],
      ape: [apeText("COMMENT", "ApeHiddenComment")],
    });
    const dir = await mkdtemp(join(tmpdir(), "taglib-review-"));
    const src = join(dir, "seed.mp3");
    const out = join(dir, "out.mp3");
    await writeFile(src, seed);
    try {
      const file = await taglibs.emscripten.open(src, {
        partial: true,
        maxHeaderSize: 10 * 1024,
        maxFooterSize: 5 * 1024,
      });
      try {
        file.removeId3v2Frames("COMM");
        await file.saveToFile(out);
      } finally {
        file.dispose();
      }
      const saved = new Uint8Array(await readFile(out));
      expect(
        containsBytes(saved, apeText("COMMENT", "ApeHiddenComment")),
        "the independent APE comment survives",
      ).toBe(true);
      expect(hasBytes(saved, "Basic"), "the raw-removed COMM is gone").toBe(
        false,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// #4: the Simple API's date normalization sends DATE then a synthetic YEAR
// clear. On APE-primary formats both map to the SAME physical item, so the
// clear must not erase the canonical date write.
describe("review regressions: Simple API on an APE-primary format", () => {
  const tempDirs: string[] = [];

  beforeAll(() => useSimpleBackend(false));

  afterAll(async () => {
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("applyTagsToFile writes the year on a WavPack file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-review-year-"));
    tempDirs.push(dir);
    const path = join(dir, "song.wv");
    await writeFile(path, new Uint8Array(await readFile(FIXTURE_PATH.wv)));

    await applyTagsToFile(path, { year: 2024 });

    for (const backend of BACKENDS) {
      const reopened = await taglibs[backend].open(path);
      try {
        expect(reopened.getProperty("DATE")).toStrictEqual(["2024"]);
        expect(reopened.properties().date).toStrictEqual(["2024"]);
      } finally {
        reopened.dispose();
      }
    }
  });
});

/**
 * Second adversarial-review round (2026-12-12). These cases cover the
 * remaining write-path findings: total-only intent through every entry point,
 * the shared numeric-pair component reducer, final raw replay at the Embind
 * save boundary, grouped-frame preflight with pending raw edits, and DIIN
 * representability. Every case is RED against the reviewed tip's binaries
 * unless labelled a baseline.
 */
describe("second review round: total-only writes and pair components", () => {
  for (const backend of BACKENDS) {
    // #2 (open): a denominator property write follows File::setProperties, so
    // it reaches ID3v2 only (MPEG's subset: ID3v2 + existing ID3v1). The APE
    // tag and its independent TRACK item are untouched. A typed setTrack()
    // total is the broadcast case and is pinned in the second half.
    it(`[${backend}] a totalTracks property write leaves the APEv2 tag alone`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TRCK", "3/12")],
        ape: [apeText("TRACK", "7")],
        id3v1: { title: "V1Title", track: 9 },
      });
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperty("totalTracks", "15");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
        expect(textFrameValue(file.getId3v2Frames(), "TRCK")).toStrictEqual(
          "3/15",
        );
      } finally {
        file.dispose();
      }
      expect(
        containsBytes(saved, apeText("TRACK", "7")),
        "the APE number keeps its own numerator",
      ).toBe(true);
      expect(
        containsBytes(saved, apeText("TRACKTOTAL", "15")),
        "the property total never reaches APE",
      ).toBe(false);
      expect(
        containsBytes(saved, apeText("TRACK", "7/15")),
        "the APE number is not folded",
      ).toBe(false);
      expect(
        id3v1TrackAtEnd(saved),
        "the ID3v1 track is untouched by a total-only write",
      ).toStrictEqual(9);

      // Typed setTrack(n, total) is a TagUnion write: it pairs each owner's
      // OWN number with the supplied total. APE stores number and total as
      // independent items (TRACK + TRACKTOTAL); ID3v1 has no total.
      const typed = await taglibs[backend].open(seed.slice());
      let typedSaved: Uint8Array;
      try {
        typed.tag().setTrack(3, 15);
        expect(typed.save()).toStrictEqual(true);
        typedSaved = typed.getFileBuffer().slice();
      } finally {
        typed.dispose();
      }
      expect(
        containsBytes(typedSaved, apeText("TRACK", "3")),
        "the typed number is written to the APE item",
      ).toBe(true);
      expect(
        containsBytes(typedSaved, apeText("TRACKTOTAL", "15")),
        "the typed total is written to APE",
      ).toBe(true);
      expect(
        id3v1TrackAtEnd(typedSaved),
        "the typed number reaches ID3v1",
      ).toStrictEqual(3);
    });

    // #2 (second half): consuming a total must remove the obsolete literal
    // spelling, or the read projection prefers the stale TXXX and reports 12.
    it(`[${backend}] a total-only write removes a stale literal total`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [textFrame("TRCK", "3/12"), txxxFrame("TRACKTOTAL", "12")],
        }),
      );
      let saved: Uint8Array;
      try {
        file.setProperties({ totalTracks: ["15"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(
          reopened.getId3v2Frames("TXXX"),
          "the stale TXXX:TRACKTOTAL is gone",
        ).toStrictEqual([]);
        expect(textFrameValue(reopened.getId3v2Frames(), "TRCK")).toStrictEqual(
          "3/15",
        );
        // Only the pair carries the total now; the typed derivation runs a
        // layer up (readTags/tag()), while properties() is the raw map.
        expect(reopened.properties().totalTracks).toBeUndefined();
      } finally {
        reopened.dispose();
      }
    });

    // #2 (third half): an owner with several TRACKNUMBER values cannot name
    // "its own numerator". Rev 3: staging succeeds (the multiplicity is an
    // OWNER property, not an intrinsic one) and the SAVE rejects with
    // MetadataError/AMBIGUOUS_VALUE on both backends; the path bytes stay
    // unchanged and a corrected retry succeeds.
    it(`[${backend}] an ambiguous multi-number total edit is rejected at the save`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TRCK", "1/12"), textFrame("TRCK", "2/11")],
      });
      const file = await taglibs[backend].open(seed.slice());
      let bytes: Uint8Array;
      try {
        file.setProperties({ totalTracks: ["15"] });
        expectAmbiguousEdit(() => file.save());
        // The failed handle is unmutated: inspect ITS buffer, not the seed,
        // BEFORE the retry overwrites it.
        const failedBytes = file.getFileBuffer().slice();
        expect(
          failedBytes,
          "the failed save's buffer is byte-identical to the input",
        ).toStrictEqual(seed);
        // The corrected retry uses the retained intent plus a complete
        // replacement and succeeds on the same handle.
        file.tag().setTrack(1, 15);
        expect(file.save()).toStrictEqual(true);
        bytes = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(bytes);
      try {
        expect(
          reopened.getId3v2Frames("TRCK").map((entry) => textOf(entry.data)),
          "the complete replacement resolves the duplicates",
        ).toStrictEqual(["1/15"]);
      } finally {
        reopened.dispose();
      }
    });

    // #3 (open): DISCNUMBER is not a basic field, so a disc total must reach
    // the primary property-map owner only — never a secondary APE DISC.
    it(`[${backend}] a disc total leaves a secondary APE disc alone`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TPOS", "1/2")],
        ape: [apeText("DISC", "7/8")],
      });
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ totalDiscs: ["3"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
        expect(textFrameValue(file.getId3v2Frames(), "TPOS")).toStrictEqual(
          "1/3",
        );
      } finally {
        file.dispose();
      }
      expect(
        containsBytes(saved, apeText("DISC", "7/8")),
        "the APE disc pair is byte-identical",
      ).toBe(true);
      expect(
        containsBytes(saved, apeText("DISC", "7/3")),
        "the APE denominator was not rewritten",
      ).toBe(false);
    });

    // #14 (open): the whole logical operation decides the pair, never the
    // object's key order. An explicit numerator clear plus a supplied total is
    // the 0/<total> sentinel in either order.
    it(`[${backend}] a cleared number plus a total writes 0/12 in either order`, async () => {
      const seed = await mp3With({ id3v2: [textFrame("TRCK", "3/12")] });
      const updates: Record<string, string[]>[] = [
        { totalTracks: ["12"], trackNumber: [] },
        { trackNumber: [], totalTracks: ["12"] },
      ];
      for (const update of updates) {
        const file = await taglibs[backend].open(seed.slice());
        try {
          file.setProperties(update);
          expect(file.save()).toStrictEqual(true);
          expect(
            file.properties().trackNumber,
            `order: ${Object.keys(update).join(",")}`,
          ).toStrictEqual(["0/12"]);
        } finally {
          file.dispose();
        }
      }
    });

    // #14 (FLAC disc): DISCTOTAL is an independent Xiph field, so clearing the
    // number must clear it too — on BOTH adapters.
    it(`[${backend}] clearing a FLAC disc number clears the sibling total`, async () => {
      const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const seeded = await taglibs[backend].open(flac.slice());
      let seedBytes: Uint8Array;
      try {
        seeded.setProperties({ discNumber: ["1"], totalDiscs: ["3"] });
        expect(seeded.save()).toStrictEqual(true);
        seedBytes = seeded.getFileBuffer().slice();
      } finally {
        seeded.dispose();
      }
      const file = await taglibs[backend].open(seedBytes.slice());
      try {
        file.setProperty("discNumber", "");
        // The staged read is the written-value record on BOTH backends: a
        // numerator clear owns the pair, so the sibling total is gone before
        // the save (third review round: the WASI snapshot used to keep it).
        expect(file.properties().discNumber).toBeUndefined();
        expect(file.properties().totalDiscs).toBeUndefined();
        expect(file.save()).toStrictEqual(true);
        expect(file.properties().discNumber).toBeUndefined();
        expect(file.properties().totalDiscs).toBeUndefined();
      } finally {
        file.dispose();
      }
    });

    // #14 (successive writes): the later total replaces the denominator the
    // earlier raw pair stated.
    it(`[${backend}] a later total replaces an earlier raw pair's denominator`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v2: [textFrame("TRCK", "3/12")] }),
      );
      try {
        file.setProperties({ trackNumber: ["3/12"] });
        file.setProperties({ totalTracks: ["15"] });
        expect(file.save()).toStrictEqual(true);
        expect(file.properties().trackNumber).toStrictEqual(["3/15"]);
      } finally {
        file.dispose();
      }
    });

    // #14 (reverse order): a later bare number keeps the total written
    // earlier; the accumulator, not encounter order, decides the pair.
    it(`[${backend}] a later bare number keeps a total written earlier`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v2: [textFrame("TRCK", "3/12")] }),
      );
      try {
        file.setProperties({ totalTracks: ["15"] });
        file.setProperties({ trackNumber: ["3"] });
        expect(file.save()).toStrictEqual(true);
        expect(file.properties().trackNumber).toStrictEqual(["3/15"]);
      } finally {
        file.dispose();
      }
    });

    // #14 (alias expansion): a computed sibling clear must run AFTER the whole
    // operation is known, so it reaches the spelling the file actually holds.
    it(`[${backend}] a computed total clear removes the alias spelling`, async () => {
      const seed = await flacWithCommentFields([
        ["TRACKNUMBER", "1"],
        ["TOTALTRACKS", "12"],
      ]);
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperty("trackNumber", "");
        expect(file.save()).toStrictEqual(true);
        expect(file.properties().trackNumber).toBeUndefined();
        expect(file.properties().totalTracks).toBeUndefined();
        expect(file.getProperty("TOTALTRACKS")).toBeUndefined();
      } finally {
        file.dispose();
      }
    });

    // #11/#4 (open): raw removal is the operation's final word for its frame
    // ID. The grouped-frame preflight must not validate the TIPL it replaces.
    it(`[${backend}] a pending raw TIPL removal outranks an unsupported grouped frame`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [
            tiplFrame([
              ["PRODUCER", "Old"],
              ["UNKNOWNROLE", "X"],
            ]),
          ],
        }),
      );
      let saved: Uint8Array;
      try {
        file.removeId3v2Frames("TIPL");
        file.setProperty("PRODUCER", "New");
        expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(
          reopened.getId3v2Frames("TIPL"),
          "the pending raw removal wins",
        ).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    });

    // #11/#3 (open): raw precedence must not depend on which structured API
    // runs last. A rating/picture write after a raw removal must not survive.
    it(`[${backend}] a raw POPM removal outranks a later rating write`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v2: [textFrame("TIT2", "Title")] }),
      );
      let saved: Uint8Array;
      try {
        file.removeId3v2Frames("POPM");
        file.setRatings([{ rating: 0.8 }]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.getId3v2Frames("POPM")).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] a raw APIC removal outranks a later picture write`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v2: [textFrame("TIT2", "Title")] }),
      );
      let saved: Uint8Array;
      try {
        file.removeId3v2Frames("APIC");
        file.addPicture({
          mimeType: "image/png",
          data: new Uint8Array([1, 2, 3]),
          type: "FrontCover",
          description: "cover",
        });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.getId3v2Frames("APIC")).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    });

    // #9/#5 DIIN: the chunk declares a character count but serializes Latin-1
    // through strlen, so a Unicode title would write a payload shorter than
    // its declared length. The unrepresentable write is excluded from DIIN.
    it(`[${backend}] a DIIN-unrepresentable title leaves the DIIN chunk intact`, async () => {
      const seed = dsdiffWithDiin("Diin Title", "Diin Artist");
      const originalDiti = dsdiffChunk(seed, "DITI");
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setTitle("ĀB");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      expect(
        dsdiffChunk(saved, "DITI"),
        "the DIIN title is not rewritten with a truncated payload",
      ).toStrictEqual(originalDiti);
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().title).toStrictEqual(["ĀB"]);
      } finally {
        reopened.dispose();
      }
    });

    // #5 DIIN: a property-map write never reaches DIIN at all (DSDIFF's
    // File::setProperties writes ID3v2 only, dsdifffile.cpp:203-206), so a
    // multi-value list leaves the chunk byte-identical.
    it(`[${backend}] a multi-value property title leaves DIIN intact`, async () => {
      const seed = dsdiffWithDiin("Diin Title", "Diin Artist");
      const originalDiti = dsdiffChunk(seed, "DITI");
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ title: ["A", "B"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      expect(dsdiffChunk(saved, "DITI")).toStrictEqual(originalDiti);
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().title).toStrictEqual(["A", "B"]);
      } finally {
        reopened.dispose();
      }
    });

    // Baseline: a typed representable single value still reaches DIIN. Guards
    // the representability exclusion from becoming a blanket skip.
    it(`[${backend}] a typed Latin-1 title still reaches DIIN`, async () => {
      const seed = dsdiffWithDiin("Diin Title", "Diin Artist");
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setTitle("Nouveau");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const expected = new Uint8Array(4 + 7);
      new DataView(expected.buffer).setUint32(0, 7);
      expected.set(enc.encode("Nouveau"), 4);
      expect(
        dsdiffChunk(saved, "DITI"),
        "the representable title is written to DIIN",
      ).toStrictEqual(expected);
    });
  }
});

/**
 * The same denominator-only intent through the Simple API entry points. The
 * standalone API writes in place, so the assertions are the saved bytes.
 */
describe("second review round: Simple API total-only writes", () => {
  const tempDirs: string[] = [];

  beforeAll(() => useSimpleBackend(false));

  afterAll(async () => {
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  const totalSeed = () =>
    mp3With({
      id3v2: [textFrame("TRCK", "3/12")],
      ape: [apeText("TRACK", "7")],
      id3v1: { title: "V1Title", track: 9 },
    });

  it("applyTagsToFile preserves each owner's numerator", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-review-total-"));
    tempDirs.push(dir);
    const path = join(dir, "seed.mp3");
    await writeFile(path, await totalSeed());

    await applyTagsToFile(path, { totalTracks: 15 });

    const saved = new Uint8Array(await readFile(path));
    expect(
      containsBytes(saved, apeText("TRACK", "7")),
      "the APE number keeps its own numerator",
    ).toBe(true);
    expect(
      containsBytes(saved, apeText("TRACKTOTAL", "15")),
      "a property total never reaches APE",
    ).toBe(false);
    expect(
      id3v1TrackAtEnd(saved),
      "the ID3v1 track is untouched",
    ).toStrictEqual(9);
    const reopened = await taglibs.wasi.open(saved);
    try {
      expect(textFrameValue(reopened.getId3v2Frames(), "TRCK")).toStrictEqual(
        "3/15",
      );
    } finally {
      reopened.dispose();
    }
  });

  it("writeTagsBatch preserves each owner's numerator", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-review-total-"));
    tempDirs.push(dir);
    const path = join(dir, "seed.mp3");
    await writeFile(path, await totalSeed());

    await writeTagsBatch([{ path, tags: { totalTracks: 15 } }]);

    const saved = new Uint8Array(await readFile(path));
    expect(
      containsBytes(saved, apeText("TRACK", "7")),
      "the APE number keeps its own numerator",
    ).toBe(true);
    expect(
      containsBytes(saved, apeText("TRACKTOTAL", "15")),
      "a property total never reaches APE",
    ).toBe(false);
    expect(
      id3v1TrackAtEnd(saved),
      "the ID3v1 track is untouched",
    ).toStrictEqual(9);
  });
});

/** Assert one rejected pair edit is the shared MetadataError contract. */
function expectAmbiguousEdit(run: () => void): void {
  let error: unknown;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(
    isMetadataError(error),
    `expected MetadataError, got ${String(error)}`,
  ).toBe(true);
  expect((error as Error).message).toMatch(/AMBIGUOUS_VALUE/);
  expect((error as MetadataError).details?.code).toStrictEqual(
    "AMBIGUOUS_VALUE",
  );
}

/**
 * Third adversarial-review round (2026-12-12): one numeric-intent pipeline and
 * one ambiguity-rejection contract.
 *
 * The same seed plus the same writes must save the same bytes on both
 * backends. The scenarios: a staged multi-numerator followed by a total (the
 * reducer used to collapse the list before native validation), an imperative
 * total then a bare number (WASI composed the stale denominator from its
 * snapshot), successive map writes over a stale literal TXXX total, a total
 * after a pending raw TRCK removal (the removal is the final word), and a
 * multi-value total. Pair ambiguity is rejected at the public write boundary
 * with MetadataError/AMBIGUOUS_VALUE on BOTH backends.
 */
describe("third review round: numeric intent and the ambiguity contract", () => {
  /** Run one scenario on both backends; return the saved bytes per backend. */
  async function savedOnBoth(
    run: (backend: Backend) => Promise<Uint8Array>,
  ): Promise<Record<Backend, Uint8Array>> {
    const saved = {} as Record<Backend, Uint8Array>;
    for (const backend of BACKENDS) saved[backend] = await run(backend);
    return saved;
  }

  it("a staged multi-numerator then a total is rejected, not collapsed", async () => {
    const saved = await savedOnBoth(async (backend) => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v2: [textFrame("TRCK", "9/9")] }),
      );
      try {
        file.setProperties({ trackNumber: ["1/12", "2/11"] });
        expectAmbiguousEdit(() => file.setProperties({ totalTracks: ["15"] }));
        expect(file.save()).toStrictEqual(true);
        return file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
    });
    expect(
      saved.wasi,
      "the rejected total must not change the saved bytes",
    ).toStrictEqual(saved.emscripten);
    for (const backend of BACKENDS) {
      const reopened = await taglibs[backend].open(saved[backend]);
      try {
        expect(
          reopened.properties().trackNumber,
          `${backend} dropped a staged numerator`,
        ).toStrictEqual(["1/12", "2/11"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it("an imperative total then a bare number saves the same pair", async () => {
    const saved = await savedOnBoth(async (backend) => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v2: [textFrame("TRCK", "3/12")] }),
      );
      try {
        file.setProperty("totalTracks", "15");
        file.setProperty("trackNumber", "5");
        expect(file.save()).toStrictEqual(true);
        return file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
    });
    expect(
      saved.wasi,
      "both backends must construct 5/15 from the same staged intent",
    ).toStrictEqual(saved.emscripten);
    for (const backend of BACKENDS) {
      const reopened = await taglibs[backend].open(saved[backend]);
      try {
        expect(textFrameValue(reopened.getId3v2Frames(), "TRCK")).toStrictEqual(
          "5/15",
        );
      } finally {
        reopened.dispose();
      }
    }
  });

  it("successive map writes remove the stale literal total", async () => {
    const saved = await savedOnBoth(async (backend) => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [textFrame("TRCK", "3/12"), txxxFrame("TRACKTOTAL", "12")],
        }),
      );
      try {
        file.setProperties({ totalTracks: ["15"] });
        file.setProperties({ trackNumber: ["5"] });
        expect(file.save()).toStrictEqual(true);
        return file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
    });
    expect(
      saved.wasi,
      "the consumed literal total must not survive on either backend",
    ).toStrictEqual(saved.emscripten);
    for (const backend of BACKENDS) {
      const reopened = await taglibs[backend].open(saved[backend]);
      try {
        expect(
          reopened.getId3v2Frames("TXXX"),
          `${backend} kept the stale TXXX:TRACKTOTAL`,
        ).toStrictEqual([]);
        expect(textFrameValue(reopened.getId3v2Frames(), "TRCK")).toStrictEqual(
          "5/15",
        );
      } finally {
        reopened.dispose();
      }
    }
  });

  it("a pending raw TRCK removal makes a total edit unambiguous", async () => {
    const saved = await savedOnBoth(async (backend) => {
      const file = await taglibs[backend].open(
        await mp3With({
          id3v2: [textFrame("TRCK", "1/12"), textFrame("TRCK", "2/11")],
        }),
      );
      try {
        file.removeId3v2Frames("TRCK");
        file.setProperties({ totalTracks: ["15"] });
        expect(file.save()).toStrictEqual(true);
        return file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
    });
    expect(
      saved.wasi,
      "a raw-removed pair frame must not make the save fail",
    ).toStrictEqual(saved.emscripten);
    for (const backend of BACKENDS) {
      const reopened = await taglibs[backend].open(saved[backend]);
      try {
        expect(
          reopened.getId3v2Frames("TRCK"),
          "the pending raw removal is the final word",
        ).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    }
  });

  for (const backend of BACKENDS) {
    it(`[${backend}] a multi-value total is rejected at the write`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v2: [textFrame("TRCK", "3/12")] }),
      );
      try {
        expectAmbiguousEdit(() =>
          file.setProperties({ totalTracks: ["15", "16"] }),
        );
        expect(
          file.properties().trackNumber,
          "the rejected edit must not mutate the pair",
        ).toStrictEqual(["3/12"]);
      } finally {
        file.dispose();
      }
    });
  }

  it("[wasi] a path-open ambiguous edit throws at the save, not the write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-review-ambiguous-"));
    const path = join(dir, "seed.mp3");
    const seed = await mp3With({
      id3v2: [textFrame("TRCK", "1/12"), textFrame("TRCK", "2/11")],
    });
    try {
      await writeFile(path, seed);
      const file = await taglibs.wasi.open(path);
      try {
        // Owner-dependent ambiguity cannot be decided above the owners, so
        // staging succeeds and the save is the rejection boundary.
        file.setProperties({ totalTracks: ["15"] });
        expectAmbiguousEdit(() => file.save());
      } finally {
        file.dispose();
      }
      // The rejected save never wrote the path, so it is untouched.
      expect(new Uint8Array(await readFile(path))).toStrictEqual(seed);

      // A corrected retry on a fresh handle succeeds.
      const retry = await taglibs.wasi.open(path);
      try {
        retry.setProperties({ totalTracks: ["15"] });
        retry.tag().setTrack(1, 15);
        expect(retry.save()).toStrictEqual(true);
      } finally {
        retry.dispose();
      }
      const reopened = await taglibs.wasi.open(path);
      try {
        expect(
          reopened.getId3v2Frames("TRCK").map((entry) => textOf(entry.data)),
        ).toStrictEqual(["1/15"]);
      } finally {
        reopened.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // #4 (third review): the fresh handle a partial-load saveToFile() rebuilds
  // on must replay the pending raw frame edits BEFORE the typed property
  // writes, or its grouped-frame preflight rejects PRODUCER against the
  // original unsupported TIPL before the removal can be delivered. WASI
  // collects the raw IDs at save time; Embind applies eagerly, so only the
  // replay order (`replayWriteRecord`) makes both agree.
  it("a partial-load reconstruct honours a pending raw TIPL removal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-review-tipl-"));
    const seed = await mp3With({
      id3v2: [
        tiplFrame([
          ["PRODUCER", "Old"],
          ["UNKNOWNROLE", "X"],
        ]),
        textFrame("TIT2", "Title"),
      ],
    });
    try {
      const saved = {} as Record<Backend, Uint8Array>;
      for (const backend of BACKENDS) {
        const file = await taglibs[backend].open(
          new File([seed.slice()], "seed.mp3"),
          { partial: true, maxHeaderSize: 1024, maxFooterSize: 256 },
        );
        try {
          expect(
            () => file.getFileBuffer(),
            "precondition: the seed must be a partial load",
          ).toThrow();
          file.removeId3v2Frames("TIPL");
          file.setProperty("PRODUCER", "New");
          const out = join(dir, `${backend}.mp3`);
          await file.saveToFile(out);
          saved[backend] = new Uint8Array(await readFile(out));
        } finally {
          file.dispose();
        }
      }
      expect(
        saved.wasi,
        "the reconstruct must succeed and agree on both backends",
      ).toStrictEqual(saved.emscripten);
      for (const backend of BACKENDS) {
        const reopened = await taglibs[backend].open(saved[backend]);
        try {
          expect(
            reopened.getId3v2Frames("TIPL"),
            `${backend} kept the raw-removed TIPL`,
          ).toStrictEqual([]);
          expect(
            textFrameValue(reopened.getId3v2Frames(), "TIT2"),
            `${backend} lost the untouched title`,
          ).toStrictEqual("Title");
        } finally {
          reopened.dispose();
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // DIIN carries one Latin-1 string per field, so an unrepresentable value is
  // deliberately excluded. Successive writes must not leave the DIIN copy on
  // one backend and a different one on the other: the last REPRESENTABLE write
  // wins, and a clear still reaches DIIN.
  it("a later unrepresentable DIIN title keeps the last representable value", async () => {
    const seed = dsdiffWithDiin("Original", "Diin Artist");
    const dir = await mkdtemp(join(tmpdir(), "taglib-review-diin-"));
    try {
      const files = {} as Record<Backend, string>;
      const saved = {} as Record<Backend, Uint8Array>;
      for (const backend of BACKENDS) {
        files[backend] = join(dir, `${backend}.dsdiff`);
        await writeFile(files[backend], seed);
        const file = await taglibs[backend].open(files[backend]);
        try {
          file.tag().setTitle("Intermediate");
          file.tag().setTitle("ĀB");
          // The WASI path-mode save-as rebuilds through saveViaFreshHandle,
          // so this exercises the deferred-intent replay too.
          await file.saveToFile(join(dir, `${backend}-out.dsdiff`));
        } finally {
          file.dispose();
        }
        saved[backend] = new Uint8Array(
          await readFile(join(dir, `${backend}-out.dsdiff`)),
        );
      }
      expect(
        saved.wasi,
        "the saved bytes must agree after successive DIIN writes",
      ).toStrictEqual(saved.emscripten);
      const expected = new Uint8Array(4 + "Intermediate".length);
      new DataView(expected.buffer).setUint32(0, "Intermediate".length);
      expected.set(enc.encode("Intermediate"), 4);
      expect(
        dsdiffChunk(saved.wasi, "DITI"),
        "the last representable DIIN value survives",
      ).toStrictEqual(expected);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a clear then an unrepresentable DIIN title clears DIIN on both", async () => {
    const seed = dsdiffWithDiin("Original", "Diin Artist");
    const saved = await savedOnBoth(async (backend) => {
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.tag().setTitle("");
        file.tag().setTitle("ĀB");
        expect(file.save()).toStrictEqual(true);
        return file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
    });
    expect(
      saved.wasi,
      "the clear must reach DIIN on both backends",
    ).toStrictEqual(saved.emscripten);
    for (const backend of BACKENDS) {
      expect(
        dsdiffChunk(saved[backend], "DITI"),
        `${backend} resurrected a cleared DIIN title`,
      ).toBeUndefined();
    }
  });
});

const MP4_DEC = new TextDecoder();

interface Mp4Box {
  readonly type: string;
  readonly body: number;
  readonly end: number;
}

/** Child boxes in [start, end) with 32-bit sizes (enough for ilst trees). */
function mp4Boxes(bytes: Uint8Array, start: number, end: number): Mp4Box[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: Mp4Box[] = [];
  let at = start;
  while (at + 8 <= end) {
    const size = view.getUint32(at);
    const type = MP4_DEC.decode(bytes.subarray(at + 4, at + 8));
    if (size < 8 || at + size > end) break;
    boxes.push({ type, body: at + 8, end: at + size });
    at += size;
  }
  return boxes;
}

/** The named atom's box along one path (meta is a full box: skip 4 bytes). */
function findMp4Box(
  bytes: Uint8Array,
  start: number,
  end: number,
  path: readonly string[],
): Mp4Box | undefined {
  for (const box of mp4Boxes(bytes, start, end)) {
    if (box.type !== path[0]) continue;
    if (path.length === 1) return box;
    const inner = box.type === "meta" ? box.body + 4 : box.body;
    const found = findMp4Box(bytes, inner, box.end, path.slice(1));
    if (found !== undefined) return found;
  }
  return undefined;
}

/** One trkn/disk `data` payload (version/flags + locale are skipped). */
function mp4PairPayload(
  bytes: Uint8Array,
  atom: "trkn" | "disk",
): Uint8Array | undefined {
  const item = findMp4Box(bytes, 0, bytes.length, [
    "moov",
    "udta",
    "meta",
    "ilst",
    atom,
  ]);
  if (item === undefined) return undefined;
  const data = findMp4Box(bytes, item.body, item.end, ["data"]);
  return data === undefined
    ? undefined
    : bytes.subarray(data.body + 8, data.end);
}

/** One trkn/disk atom payload (reserved, number, total, reserved). */
function pairAtomBytes(number: number, total: number): Uint8Array {
  return new Uint8Array([
    0,
    0,
    (number >> 8) & 0xff,
    number & 0xff,
    (total >> 8) & 0xff,
    total & 0xff,
    0,
    0,
  ]);
}

/** One rejected public write with its required MetadataError code. */
function expectWriteCode(run: () => void, code: string): void {
  let error: unknown;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(
    isMetadataError(error),
    `expected MetadataError, got ${String(error)}`,
  ).toBe(true);
  expect((error as Error).message).toContain(code);
  expect((error as MetadataError).details?.code).toStrictEqual(code);
}

/**
 * Rev 3 acceptance (plan §D): component writes, the discriminator scenarios,
 * and the staged/saved read split. Every scenario runs on both backends.
 */
describe("rev-3 component writes: discriminator scenarios", () => {
  const tempDirs: string[] = [];
  afterAll(async () => {
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function tempPath(name: string, bytes: Uint8Array): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "taglib-rev3-"));
    tempDirs.push(dir);
    const path = join(dir, name);
    await writeFile(path, bytes);
    return path;
  }

  it("(a) a total-only MPEG write preserves APE 7 and ID3v1 9 byte-identically", async () => {
    const seed = await mp3With({
      id3v2: [textFrame("TRCK", "3/12")],
      ape: [apeText("TRACK", "7")],
      id3v1: { title: "V1Title", track: 9 },
    });
    const saved = {} as Record<Backend, Uint8Array>;
    for (const backend of BACKENDS) {
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperties({ totalTracks: ["15"] });
        expect(file.save()).toStrictEqual(true);
        saved[backend] = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved[backend]);
      try {
        expect(
          textFrameValue(reopened.getId3v2Frames(), "TRCK"),
          `${backend}: ID3v2 folds the total`,
        ).toStrictEqual("3/15");
      } finally {
        reopened.dispose();
      }
      expect(
        containsBytes(saved[backend], apeText("TRACK", "7")),
        `${backend}: APE keeps its own numerator`,
      ).toBe(true);
      expect(
        containsBytes(saved[backend], apeText("TRACKTOTAL", "15")),
        `${backend}: a property total never reaches APE`,
      ).toBe(false);
      expect(
        id3v1TrackAtEnd(saved[backend]),
        `${backend}: ID3v1 has no total and keeps its byte`,
      ).toStrictEqual(9);
    }
    expect(saved.wasi, "the discriminator is byte-identical").toStrictEqual(
      saved.emscripten,
    );
  });

  it("(b) raw 03/012 on FLAC stays literal and byte-identical", async () => {
    const seed = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const saved = {} as Record<Backend, Uint8Array>;
    for (const backend of BACKENDS) {
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperty("TRACKNUMBER", "03/012");
        expect(file.save()).toStrictEqual(true);
        saved[backend] = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved[backend]);
      try {
        expect(
          reopened.properties().trackNumber,
          `${backend}: the raw pair is literal on a separate-field owner`,
        ).toStrictEqual(["03/012"]);
      } finally {
        reopened.dispose();
      }
    }
    expect(saved.wasi, "the literal pair is byte-identical").toStrictEqual(
      saved.emscripten,
    );
  });

  it("(c) exact MP4 5/10 -> typed 7 -> total clear is (7,0) on the atom", async () => {
    const seed = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    const saved = {} as Record<Backend, Uint8Array>;
    for (const backend of BACKENDS) {
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setMP4Item("trkn", "5/10");
        file.tag().setTrack(7);
        expect(
          file.getMP4Item("trkn"),
          `${backend}: the typed numerator inherits the exact baseline`,
        ).toStrictEqual("7/10");
        file.setProperties({ totalTracks: [] });
        expect(
          file.getMP4Item("trkn"),
          `${backend}: the total clear resolves (7,0); the item getter renders a zero total bare`,
        ).toStrictEqual("7");
        expect(file.save()).toStrictEqual(true);
        saved[backend] = file.getFileBuffer().slice();
        expect(
          mp4PairPayload(saved[backend], "trkn"),
          `${backend}: the named trkn data payload is (7,0)`,
        ).toStrictEqual(pairAtomBytes(7, 0));
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved[backend]);
      try {
        expect(
          reopened.getMP4Item("trkn"),
          `${backend}: the reopened atom renders the zero total bare`,
        ).toStrictEqual("7");
      } finally {
        reopened.dispose();
      }
    }
    expect(saved.wasi, "the resolved atom is byte-identical").toStrictEqual(
      saved.emscripten,
    );
  });
});

describe("rev-3 component writes: clear algebra and precedence", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] setTrack(0) then a numerator list saves with no denominator`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v2: [textFrame("TRCK", "3/12")] }),
      );
      try {
        file.tag().setTrack(0);
        file.setProperties({ trackNumber: ["1", "2"] });
        expect(file.save()).toStrictEqual(true);
        const frames = file.getId3v2Frames("TRCK");
        expect(frames).toHaveLength(1);
        expect(textOf(frames[0].data).split("\0")).toStrictEqual(["1", "2"]);
        expect(textOf(frames[0].data)).not.toContain("/");
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] raw 3/12 then total 15 saves 3/15; the reverse keeps 3/12`, async () => {
      const seed = await mp3With({ id3v2: [textFrame("TRCK", "3/12")] });
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperties({ trackNumber: ["3/12"] });
        file.setProperties({ totalTracks: ["15"] });
        expect(file.save()).toStrictEqual(true);
        expect(file.properties().trackNumber).toStrictEqual(["3/15"]);
      } finally {
        file.dispose();
      }
      const reverse = await taglibs[backend].open(seed.slice());
      try {
        reverse.setProperties({ totalTracks: ["15"] });
        reverse.setProperties({ trackNumber: ["3/12"] });
        expect(reverse.save()).toStrictEqual(true);
        expect(reverse.properties().trackNumber).toStrictEqual(["3/12"]);
      } finally {
        reverse.dispose();
      }
    });

    it(`[${backend}] raw 3/12 then total clear saves 3; then typed 5 saves 5/12`, async () => {
      const seed = await mp3With({ id3v2: [textFrame("TRCK", "3/12")] });
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperties({ trackNumber: ["3/12"] });
        file.setProperties({ totalTracks: [] });
        expect(file.save()).toStrictEqual(true);
        expect(file.properties().trackNumber).toStrictEqual(["3"]);
      } finally {
        file.dispose();
      }
      const typed = await taglibs[backend].open(seed.slice());
      try {
        typed.setProperties({ trackNumber: ["3/12"] });
        typed.tag().setTrack(5);
        expect(typed.save()).toStrictEqual(true);
        expect(typed.properties().trackNumber).toStrictEqual(["5/12"]);
      } finally {
        typed.dispose();
      }
    });

    it(`[${backend}] a superseded raw pair does not supply the typed denominator`, async () => {
      const file = await taglibs[backend].open(
        await mp3With({ id3v2: [textFrame("TRCK", "3/10")] }),
      );
      try {
        file.setProperties({ trackNumber: ["3/12"] });
        file.tag().setTrack(5);
        expect(file.save()).toStrictEqual(true);
        expect(
          file.properties().trackNumber,
          "the typed numerator inherits the on-disk denominator, not the raw one",
        ).toStrictEqual(["5/10"]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] WAV setTrack keeps TRCK's slash and leaves a TXXX total alone`, async () => {
      // Seed the on-disk pair + independent total first; a typed number-only
      // operation then inherits TRCK's own slash (only number frames count).
      const seeded = await taglibs[backend].open(wavSeed.slice());
      let seed: Uint8Array;
      try {
        seeded.setProperties({ TRACKNUMBER: ["3/12"], TRACKTOTAL: ["15"] });
        expect(seeded.save()).toStrictEqual(true);
        seed = seeded.getFileBuffer().slice();
      } finally {
        seeded.dispose();
      }
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setTrack(5);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const id3 = riffId3Payload(saved);
      // The number assignment mutates only TRCK (its own slash is preserved);
      // the TXXX total is an independent component and is never folded in.
      expect(hasBytes(id3, "5/12"), `${backend}: TRCK keeps its slash`).toBe(
        true,
      );
      expect(hasBytes(id3, "TRACKTOTAL")).toBe(true);
      expect(hasBytes(id3, "5/15"), `${backend}: no fold into TRCK`).toBe(
        false,
      );
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().trackNumber).toStrictEqual(["5/12"]);
        expect(reopened.properties().totalTracks).toStrictEqual(["15"]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

/**
 * Implementation-review closure (2026-12-12): the six Criticals and the named
 * test defects. Every scenario runs on both backends.
 */
describe("implementation review closure: boundaries and settlement", () => {
  const tempDirs: string[] = [];
  afterAll(async () => {
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "taglib-review2-"));
    tempDirs.push(dir);
    return dir;
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] a mixed operation collides at save and keeps the whole operation staged`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "Original")],
        ape: [apeItem("TRACK", new Uint8Array([9, 9]), APE_BINARY)],
      });
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        // Both backends stage the whole operation; a collision is a SAVE-time
        // preflight result, never a partial eager mutation.
        file.tag().setTitle("Changed");
        file.tag().setTrack(4);
        expect(file.properties().title).toStrictEqual(["Changed"]);
        expect(file.properties().trackNumber).toStrictEqual(["4"]);
        expectWriteCode(() => file.save(), "BINARY_COLLISION");
        expect(
          file.getFileBuffer(),
          "the failed save's buffer is the untouched input",
        ).toStrictEqual(seed);
        expect(
          file.properties().title,
          "the accepted title remains staged after the native rejection",
        ).toStrictEqual(["Changed"]);
        // Correcting the number to a clear commits the retained title.
        file.tag().setTrack(0);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().title).toStrictEqual(["Changed"]);
        expect(reopened.properties().trackNumber).toBeUndefined();
        expect(
          reopened.getProperty("TRACK"),
          "the binary APE pair target survives the clear",
        ).toBeUndefined();
      } finally {
        reopened.dispose();
      }
      expect(
        containsBytes(
          saved,
          apeItem("TRACK", new Uint8Array([9, 9]), APE_BINARY),
        ),
        "the binary APE TRACK payload is physically intact",
      ).toBe(true);
    });

    it(`[${backend}] a save-as reconstruction rejects the same collision without touching the destination`, async () => {
      const dir = await tempDir();
      const source = join(dir, "source.mp3");
      const destination = join(dir, "destination.mp3");
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "Original")],
        ape: [apeItem("TRACK", new Uint8Array([9, 9]), APE_BINARY)],
      });
      await writeFile(source, seed);
      const file = await taglibs[backend].open(source);
      try {
        file.tag().setTitle("Changed");
        file.tag().setTrack(4);
        await expect(file.saveToFile(destination)).rejects.toThrow(
          /BINARY_COLLISION/,
        );
        expect(
          await readFile(destination).catch(() => undefined),
          "a preflight rejection never creates the destination",
        ).toBeUndefined();
        expect(
          file.properties().title,
          "the reconstruction failure leaves the editing handle staged",
        ).toStrictEqual(["Changed"]);
        file.tag().setTrack(0);
        await file.saveToFile(destination);
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(destination);
      try {
        expect(reopened.properties().title).toStrictEqual(["Changed"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] an MP4 rejected operation leaves fields, baseline and log untouched`, async () => {
      const seed = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
      const file = await taglibs[backend].open(seed.slice());
      let originalTitle: string | undefined;
      let saved: Uint8Array;
      try {
        originalTitle = file.properties().title?.[0];
        expect(originalTitle).toBeDefined();
        file.setMP4Item("trkn", "5/10");
        expectWriteCode(
          () =>
            file.setProperties({ title: ["Changed"], TRACKNUMBER: ["bad"] }),
          "INVALID_INPUT",
        );
        expect(
          file.properties().title,
          "the rejected grammar check commits no field",
        ).toStrictEqual([originalTitle]);
        expect(
          file.getMP4Item("trkn"),
          "the exact baseline is untouched by the rejection",
        ).toStrictEqual("5/10");
        expectWriteCode(
          () =>
            file.setProperties({
              title: ["Changed"],
              totalTracks: ["12", "15"],
            }),
          "AMBIGUOUS_VALUE",
        );
        expect(file.properties().title).toStrictEqual([originalTitle]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.properties().title).toStrictEqual([originalTitle]);
        expect(reopened.getMP4Item("trkn")).toStrictEqual("5/10");
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] an MP4 total-only write stages the baseline projection and supersedes a stale atom`, async () => {
      const seed = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
      const seeded = await taglibs[backend].open(seed.slice());
      let pairSeed: Uint8Array;
      try {
        seeded.setMP4Item("trkn", "3/12");
        expect(seeded.save()).toStrictEqual(true);
        pairSeed = seeded.getFileBuffer().slice();
      } finally {
        seeded.dispose();
      }
      let savedTotal: Uint8Array;
      const file = await taglibs[backend].open(pairSeed);
      try {
        file.setProperties({ totalTracks: ["15"] });
        expect(
          file.properties().trackNumber,
          "the staged projection starts from the original atom, not the resolved edit",
        ).toStrictEqual(["3/12"]);
        expect(file.properties().totalTracks).toStrictEqual(["15"]);
        expect(file.getMP4Item("trkn")).toStrictEqual("3/15");
        expect(file.save()).toStrictEqual(true);
        savedTotal = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(savedTotal);
      try {
        expect(
          reopened.getMP4Item("trkn"),
          "the saved atom carries the new total",
        ).toStrictEqual("3/15");
      } finally {
        reopened.dispose();
      }
      const unchanged = await taglibs[backend].open(pairSeed);
      try {
        expect(
          unchanged.getMP4Item("trkn"),
          "the original seed bytes are unchanged input",
        ).toStrictEqual("3/12");
      } finally {
        unchanged.dispose();
      }

      // A no-atom total then clear leaves NO superseded resolved edit behind.
      const without = await taglibs[backend].open(seed.slice());
      let cleared: Uint8Array;
      try {
        without.removeMP4Item("trkn");
        without.setProperties({ totalTracks: ["12"] });
        expect(without.getMP4Item("trkn")).toStrictEqual("0/12");
        without.setProperties({ totalTracks: [] });
        expect(without.getMP4Item("trkn")).toBeUndefined();
        expect(without.save()).toStrictEqual(true);
        cleared = without.getFileBuffer().slice();
      } finally {
        without.dispose();
      }
      expect(
        mp4PairPayload(cleared, "trkn"),
        "the superseded resolved atom edit is removed",
      ).toBeUndefined();
    });

    it(`[${backend}] a one-shot typed disc number inherits the stated denominator`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TPOS", "3/12")],
      });
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        mergeTagUpdates(file, { discNumber: 5 });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(
          reopened.properties().discNumber,
          "the typed disc keeps its numerator provenance through ingestion",
        ).toStrictEqual(["5/12"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] canonical total spellings outrank aliases through the public map`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TRCK", "3/10")],
      });
      for (const order of [
        { TRACKTOTAL: ["12"], TOTALTRACKS: ["15"] },
        { TOTALTRACKS: ["15"], TRACKTOTAL: ["12"] },
      ]) {
        const file = await taglibs[backend].open(seed.slice());
        let saved: Uint8Array;
        try {
          file.setProperties(order);
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer().slice();
        } finally {
          file.dispose();
        }
        const reopened = await taglibs[backend].open(saved);
        try {
          expect(
            reopened.properties().trackNumber,
            "the canonical spelling wins regardless of insertion order",
          ).toStrictEqual(["3/12"]);
        } finally {
          reopened.dispose();
        }
      }
    });

    it(`[${backend}] different-destination save-as does not settle; in-place does`, async () => {
      const dir = await tempDir();
      const seed = await mp3With({
        id3v2: [textFrame("TRCK", "3/10")],
      });
      // Save-as (pathless buffer): the editing handle keeps its raw intent.
      const asIs = await taglibs[backend].open(seed.slice());
      const first = join(dir, "first.mp3");
      const second = join(dir, "second.mp3");
      try {
        asIs.setProperties({ trackNumber: ["3/12"] });
        await asIs.saveToFile(first);
        asIs.tag().setTrack(5);
        await asIs.saveToFile(second);
      } finally {
        asIs.dispose();
      }
      for (const [path, expected] of [
        [first, "3/12"],
        [second, "5/10"],
      ] as const) {
        const reopened = await taglibs[backend].open(path);
        try {
          expect(
            reopened.properties().trackNumber,
            `save-as leaves the source baseline untouched (${path})`,
          ).toStrictEqual([expected]);
        } finally {
          reopened.dispose();
        }
      }

      // In-place (same source path) settles; the next edit inherits the
      // committed denominator.
      const source = join(dir, "source.mp3");
      await writeFile(source, seed);
      const inPlace = await taglibs[backend].open(source);
      try {
        inPlace.setProperties({ trackNumber: ["3/12"] });
        await inPlace.saveToFile();
        inPlace.tag().setTrack(5);
        await inPlace.saveToFile();
      } finally {
        inPlace.dispose();
      }
      const reopened = await taglibs[backend].open(source);
      try {
        expect(
          reopened.properties().trackNumber,
          "the in-place save settled and the committed source is the baseline",
        ).toStrictEqual(["5/12"]);
      } finally {
        reopened.dispose();
      }

      // An equivalent relative spelling of the same source is in-place too.
      const relativeSource = join(dir, "relative.mp3");
      await writeFile(relativeSource, seed);
      const equivalent = await taglibs[backend].open(resolve(relativeSource));
      try {
        equivalent.setProperties({ trackNumber: ["3/12"] });
        await equivalent.saveToFile(relative(process.cwd(), relativeSource));
        equivalent.tag().setTrack(5);
        await equivalent.saveToFile();
      } finally {
        equivalent.dispose();
      }
      const relativeReopen = await taglibs[backend].open(relativeSource);
      try {
        expect(
          relativeReopen.properties().trackNumber,
          "path identity (not string equality) decides in-place",
        ).toStrictEqual(["5/12"]);
      } finally {
        relativeReopen.dispose();
      }
    });

    it(`[${backend}] a destination I/O failure keeps the source intent for retry`, async () => {
      const dir = await tempDir();
      const seed = await mp3With({ id3v2: [textFrame("TIT2", "Original")] });
      const file = await taglibs[backend].open(seed.slice());
      const good = join(dir, "good.mp3");
      try {
        file.setProperties({ title: ["Kept"] });
        const directoryTarget = join(dir, "a-directory");
        await writeFile(directoryTarget, new Uint8Array(0));
        await rm(directoryTarget);
        const { mkdir } = await import("node:fs/promises");
        await mkdir(directoryTarget);
        await expect(file.saveToFile(directoryTarget)).rejects.toThrow();
        expect(
          file.properties().title,
          "the pre-commit failure keeps the staged intent",
        ).toStrictEqual(["Kept"]);
        await file.saveToFile(good);
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(good);
      try {
        expect(reopened.properties().title).toStrictEqual(["Kept"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] ASF and Matroska pair records survive an unrelated nonbasic edit`, async () => {
      for (const format of ["wma", "mka"] as const) {
        const seed = new Uint8Array(await readFile(FIXTURE_PATH[format]));
        const seeded = await taglibs[backend].open(seed.slice());
        let pairSeed: Uint8Array;
        try {
          seeded.setProperties({ TRACKNUMBER: ["3"], TRACKTOTAL: ["12"] });
          expect(seeded.save()).toStrictEqual(true);
          pairSeed = seeded.getFileBuffer().slice();
        } finally {
          seeded.dispose();
        }
        const file = await taglibs[backend].open(pairSeed);
        let saved: Uint8Array;
        try {
          file.setProperty("REPLAYGAIN_TRACK_GAIN", "-7.0 dB");
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer().slice();
        } finally {
          file.dispose();
        }
        const reopened = await taglibs[backend].open(saved);
        try {
          expect(
            reopened.properties().trackNumber,
            `${format}: the pair number survives the replace path`,
          ).toStrictEqual(["3"]);
          expect(
            reopened.properties().totalTracks,
            `${format}: the independent total survives the replace path`,
          ).toStrictEqual(["12"]);
          expect(reopened.getProperty("REPLAYGAIN_TRACK_GAIN")).toStrictEqual([
            "-7.0 dB",
          ]);
        } finally {
          reopened.dispose();
        }
      }
    });
  }

  it("[emscripten] an in-place partial save settles and the committed source becomes the baseline", async () => {
    const dir = await tempDir();
    const source = join(dir, "partial.mp3");
    // TRCK is inside the header window, so the handle can stage and resolve it
    // while the audio between the windows is absent.
    const seed = await mp3With({ id3v2: [textFrame("TRCK", "3/12")] });
    await writeFile(source, seed);
    const file = await taglibs.emscripten.open(source, {
      partial: true,
      maxHeaderSize: 8 * 1024,
      maxFooterSize: 8 * 1024,
    });
    try {
      expect(
        () => file.getFileBuffer(),
        "the loader took the partial branch (the windows are < the file)",
      ).toThrow(/partially loaded/);
      // Commit a total-only edit in place: 3/12 -> 3/15.
      file.setProperties({ totalTracks: ["15"] });
      await file.saveToFile();
      // A later BARE raw numerator combines with a still-staged explicit
      // total (§B5.2). Settlement must discard that total, so this write
      // replaces the pair instead: a replay would produce 7/15.
      file.setProperties({ trackNumber: ["7"] });
      await file.saveToFile();
    } finally {
      file.dispose();
    }
    const check = await taglibs.emscripten.open(source);
    try {
      expect(
        check.properties().trackNumber,
        "the first in-place save settled its total intent",
      ).toStrictEqual(["7"]);
    } finally {
      check.dispose();
    }
  });

  it("writeTagsBatch keeps both total spellings and ranks the canonical one", async () => {
    await useSimpleBackend(false);
    const dir = await tempDir();
    const path = join(dir, "batch.mp3");
    await writeFile(
      path,
      await mp3With({ id3v2: [textFrame("TRCK", "3/10")] }),
    );
    await writeTagsBatch([
      {
        path,
        properties: { TRACKTOTAL: ["12"], TOTALTRACKS: ["15"] },
      },
    ]);
    const reopened = await taglibs.emscripten.open(path);
    try {
      expect(
        reopened.properties().trackNumber,
        "batch ingestion preserves the spellings until the reducer ranks them",
      ).toStrictEqual(["3/12"]);
    } finally {
      reopened.dispose();
    }
  });
});

/**
 * Review closure (round 6): physical mask derivation, save-as and failed-commit
 * baselines, owner-capability classification, and the MP4 baseline projection.
 * Every case asserts the physical saved bytes or the owner's staged state.
 */
describe("review closure: masks, settlement and owner capability", () => {
  const tempDirs: string[] = [];
  afterAll(async () => {
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "taglib-closure-"));
    tempDirs.push(dir);
    return dir;
  }

  const COMMENT30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";

  function trailingBlock(bytes: Uint8Array): Uint8Array | undefined {
    if (bytes.length < 128) return undefined;
    const block = bytes.subarray(bytes.length - 128);
    return dec.decode(block.subarray(0, 3)) === "TAG"
      ? block.slice()
      : undefined;
  }

  // Review Critical (a): a title makes the delta ID3v1-dirty, but only a
  // physical ID3v1 TRACK mutation authorizes the v1.0 -> v1.1 layout change
  // (§B6). The total is a logical intent, not a physical track write.
  for (const backend of BACKENDS) {
    it(`[${backend}] a mixed title + total edit preserves the 30-byte ID3v1.0 comment`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "OldTitle")],
        id3v1: { title: "Changed", comment30: COMMENT30 },
      });
      const before = trailingBlock(seed);
      expect(before?.[125]).not.toStrictEqual(0);
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ title: ["Changed"], TRACKTOTAL: ["15"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const after = trailingBlock(saved);
      expect(
        after?.subarray(97, 127),
        "the full 30-byte comment region is byte-identical",
      ).toStrictEqual(before?.subarray(97, 127));
      expect(id3v1AtEnd(saved)?.title).toStrictEqual("Changed");
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(textFrameValue(reopened.getId3v2Frames(), "TRCK")).toStrictEqual(
          "0/15",
        );
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] a mixed title + excluded multi-value number preserves the ID3v1.0 comment`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "OldTitle")],
        id3v1: { title: "Changed", comment30: COMMENT30 },
      });
      const before = trailingBlock(seed);
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ title: ["Changed"], trackNumber: ["1", "2"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const after = trailingBlock(saved);
      expect(
        after?.subarray(97, 127),
        "an excluded ID3v1 number never authorizes the v1.1 layout",
      ).toStrictEqual(before?.subarray(97, 127));
      expect(
        after?.[126],
        "the skipped track byte (inside the v1.0 comment) is untouched",
      ).toStrictEqual(before?.[126]);
    });

    // Review Critical (c)/Important: a pathless partial handle's save-as output
    // is a destination, never the editing handle's committed source baseline.
    it(`[${backend}] a pathless partial save-as never advances the committed baseline`, async () => {
      const dir = await tempDir();
      const first = join(dir, "first.mp3");
      const second = join(dir, "second.mp3");
      const seed = await mp3With({ id3v2: [textFrame("TRCK", "3/10")] });
      const file = await taglibs[backend].open(
        new File([Uint8Array.from(seed)], "seed.mp3", {
          type: "audio/mpeg",
        }),
        { partial: true, maxHeaderSize: 8 * 1024, maxFooterSize: 8 * 1024 },
      );
      try {
        expect(
          () => file.getFileBuffer(),
          "the load is genuinely partial",
        ).toThrow(/partially loaded/);
        file.setProperties({ trackNumber: ["3/12"] });
        await file.saveToFile(first);
        file.tag().setTrack(5);
        await file.saveToFile(second);
      } finally {
        file.dispose();
      }
      for (const [path, expected] of [
        [first, "3/12"],
        [second, "5/10"],
      ] as const) {
        const reopened = await taglibs[backend].open(path);
        try {
          expect(
            reopened.properties().trackNumber,
            `save-as layers on the original source (${path})`,
          ).toStrictEqual([expected]);
        } finally {
          reopened.dispose();
        }
      }
    });

    // Review Critical (c): a hard link is the same file (identity is the
    // device+inode, not the resolved spelling), so saving through it settles.
    it(`[${backend}] a hard link to the source is treated as in-place`, async () => {
      const dir = await tempDir();
      const source = join(dir, "source.mp3");
      const alias = join(dir, "alias.mp3");
      const seed = await mp3With({ id3v2: [textFrame("TRCK", "3/10")] });
      await writeFile(source, seed);
      await link(source, alias);
      const file = await taglibs[backend].open(source);
      try {
        file.setProperties({ trackNumber: ["3/12"] });
        await file.saveToFile(alias);
        file.tag().setTrack(5);
        await file.saveToFile();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(source);
      try {
        expect(
          reopened.properties().trackNumber,
          "the in-place save settled on the committed denominator",
        ).toStrictEqual(["5/12"]);
      } finally {
        reopened.dispose();
      }
    });

    // Review Important: the capability is the LOADED owner's class, not a
    // 4 KiB re-classification. A FLAC behind a larger ID3v2 tag is still a
    // separate-field owner, so a multi-value Xiph total is ordinary data.
    it(`[${backend}] a FLAC behind a 6 KiB ID3v2 tag accepts a multi-value total`, async () => {
      const frameBody = cat(
        new Uint8Array([3]),
        enc.encode("BIG"),
        new Uint8Array([0]),
        enc.encode("x".repeat(6000)),
      );
      // The ID3v2 tag is larger than the 4 KiB header window, so a byte-based
      // re-classifier would answer MP3 where the loaded owner is a FLAC.
      const seed = await flacWithPrependedId3([frame("TXXX", frameBody)]);
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        expect(
          () => file.setProperties({ totalTracks: ["12", "15"] }),
          "a separate-field owner has no intrinsic total ambiguity",
        ).not.toThrow();
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(
          reopened.properties().totalTracks,
          "the Xiph total list is stored verbatim",
        ).toStrictEqual(["12", "15"]);
      } finally {
        reopened.dispose();
      }
    });

    // Review Important: the WASI MP4 baseline projection writes camelCase
    // snapshot keys; the resolved pair edit's manufactured numerator must not
    // survive a total-only operation with no exact baseline.
    it(`[${backend}] a no-atom MP4 total manufactures no numerator property`, async () => {
      const seed = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        file.removeMP4Item("trkn");
        file.setProperties({ totalTracks: ["12"] });
        expect(
          file.properties().trackNumber,
          "no manufactured 0/total numerator property",
        ).toBeUndefined();
        expect(file.getMP4Item("trkn")).toStrictEqual("0/12");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(reopened.getMP4Item("trkn")).toStrictEqual("0/12");
      } finally {
        reopened.dispose();
      }
    });
  }
});

/**
 * Architecture change 2 (taglib-kabx.2): one commit coordinator and one
 * committed baseline. Every save selects the same baseline, renders the
 * captured pending-write record independently, commits the destination, and
 * only then settles the editing handle. These are the review-named failures:
 * the seven scenarios below were chosen so each fails at 736e6eb for a distinct
 * reason (a baseline that prefers preserved/stale bytes, a settlement that
 * skips the read projection, or a commit that discards its output when the
 * reload fails).
 */
describe("save settlement and the committed bytes", () => {
  const tempDirs: string[] = [];
  afterAll(async () => {
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "taglib-commit-"));
    tempDirs.push(dir);
    return dir;
  }

  /** The ambiguous seed two owners cannot reconcile for a total-only write. */
  async function ambiguousPairSeed(): Promise<Uint8Array> {
    return mp3With({
      id3v2: [textFrame("TRCK", "3/12"), textFrame("TRCK", "4/12")],
    });
  }

  async function expectAmbiguousSave(run: () => Promise<void>): Promise<void> {
    let error: unknown;
    try {
      await run();
    } catch (caught) {
      error = caught;
    }
    expect(
      isMetadataError(error),
      `expected MetadataError, got ${String(error)}`,
    ).toBe(true);
    expect((error as MetadataError).details?.code).toStrictEqual(
      "AMBIGUOUS_VALUE",
    );
  }

  interface AdoptionSeam {
    loadFromBuffer: (this: unknown, data: Uint8Array) => boolean;
    destroy?: () => void;
  }

  /**
   * Fail the second JS-side native buffer load in the next save: the first is
   * the pre-attempt baseline render, the second is the post-commit adoption.
   * The native prototype is shared by every Embind handle, so this reaches the
   * editing handle's adoption without touching its JS wrapper.
   */
  function failSecondLoad(file: unknown): () => void {
    const { module } = file as {
      module: { createFileHandle(): AdoptionSeam };
    };
    const probe = module.createFileHandle();
    const proto = Object.getPrototypeOf(probe) as AdoptionSeam;
    const original = proto.loadFromBuffer;
    let loads = 0;
    proto.loadFromBuffer = function (this: unknown, data: Uint8Array): boolean {
      loads += 1;
      // Corrupt bytes, not a thrown stub: the real load path runs (clears the
      // committed record first) and then fails to decode them.
      const input = loads > 1 ? new Uint8Array([1, 2, 3, 4]) : data;
      return original.call(this, input);
    };
    return () => {
      proto.loadFromBuffer = original;
      probe.destroy?.();
    };
  }

  // Failure 1: a failed in-place reconstruction used to preserve the
  // pre-attempt bytes as the committed source. A later successful direct WASI
  // save advanced the path, but the preserved bytes stayed preferred, so the
  // next save-as resurrected the original (ambiguous) pair.
  for (const backend of BACKENDS) {
    // WASI path mode is the failing half; the Emscripten half is a BASELINE
    // that asserts the backends agree on the committed pair.
    it(`[${backend}] a failed in-place reconstruct then a direct save does not resurrect old bytes`, async () => {
      const dir = await tempDir();
      const source = join(dir, "source.mp3");
      const other = join(dir, "other.mp3");
      await writeFile(source, await ambiguousPairSeed());
      const file = await taglibs[backend].open(source);
      try {
        file.setProperties({ totalTracks: ["15"] });
        await expectAmbiguousSave(() => file.saveToFile());
        expect(
          new Uint8Array(await readFile(source)),
          "a rejected preflight leaves the destination untouched",
        ).toStrictEqual(await ambiguousPairSeed());
        // The explicit numerator resolves the ambiguity and the direct save
        // commits 5/15 to the handle's own storage.
        file.setProperties({ trackNumber: ["5"] });
        expect(file.save()).toStrictEqual(true);
        await file.saveToFile(other);
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(other);
      try {
        expect(
          reopened.properties().trackNumber,
          "the save-as renders from the committed source, not preserved bytes",
        ).toStrictEqual(["5/15"]);
      } finally {
        reopened.dispose();
      }
    });

    // Failure 3: the same stale preserved bytes, observed on the in-place
    // destination: a direct save committed 5/15 and the next in-place
    // reconstruction wrote the pre-correction pair over it.
    it(`[${backend}] preserved WASI bytes do not survive a successful direct save`, async () => {
      const dir = await tempDir();
      const source = join(dir, "source.mp3");
      await writeFile(source, await ambiguousPairSeed());
      const file = await taglibs[backend].open(source);
      try {
        file.setProperties({ totalTracks: ["15"] });
        await expectAmbiguousSave(() => file.saveToFile());
        file.setProperties({ trackNumber: ["5"] });
        expect(file.save()).toStrictEqual(true);
        await file.saveToFile();
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(source);
      try {
        expect(
          reopened.properties().trackNumber,
          "the in-place baseline is the committed source, not preserved bytes",
        ).toStrictEqual(["5/15"]);
      } finally {
        reopened.dispose();
      }
    });

    // Failure 4: a relative spelling of the source must be classified as
    // in-place by device/inode, not string equality. The added picture is the
    // discriminator: an unsettled save-as replays it onto the already
    // committed destination and produces a duplicate.
    it(`[${backend}] a relative spelling of the source counts as in-place`, async () => {
      const dir = await tempDir();
      const source = join(dir, "source.mp3");
      const other = join(dir, "other.mp3");
      await writeFile(
        source,
        await mp3With({ id3v2: [textFrame("TRCK", "3/10")] }),
      );
      const file = await taglibs[backend].open(resolve(source));
      try {
        file.addPicture(TEST_PICTURES.frontCover);
        await file.saveToFile(relative(process.cwd(), source));
        file.setProperty("artist", "After In-Place");
        await file.saveToFile(other);
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(other);
      try {
        expect(
          reopened.getPictures().length,
          "an in-place save settled the picture write (no replay duplicate)",
        ).toStrictEqual(1);
        expect(reopened.tag().artist).toStrictEqual("After In-Place");
      } finally {
        reopened.dispose();
      }
    });

    // Failure 5: a hard link is the same inode, so it is in-place too.
    it(`[${backend}] a hard link to the source counts as in-place`, async () => {
      const dir = await tempDir();
      const source = join(dir, "source.mp3");
      const alias = join(dir, "alias.mp3");
      const other = join(dir, "other.mp3");
      await writeFile(
        source,
        await mp3With({ id3v2: [textFrame("TRCK", "3/10")] }),
      );
      await link(source, alias);
      const file = await taglibs[backend].open(source);
      try {
        file.addPicture(TEST_PICTURES.frontCover);
        await file.saveToFile(alias);
        file.setProperty("artist", "After In-Place");
        await file.saveToFile(other);
      } finally {
        file.dispose();
      }
      const reopened = await taglibs[backend].open(other);
      try {
        expect(
          reopened.getPictures().length,
          "the hard-link save settled the picture write (no replay duplicate)",
        ).toStrictEqual(1);
        expect(reopened.tag().artist).toStrictEqual("After In-Place");
      } finally {
        reopened.dispose();
      }
    });

    // Failure 6: a different-destination save-as must never settle the
    // editing handle. The picture stays staged and is replayed on the next
    // save-as, which must layer on the ORIGINAL source baseline (3/10).
    it(`[${backend}] a different-destination save-as leaves the handle unsettled`, async () => {
      const dir = await tempDir();
      const source = join(dir, "source.mp3");
      const first = join(dir, "first.mp3");
      const second = join(dir, "second.mp3");
      const seed = await mp3With({ id3v2: [textFrame("TRCK", "3/10")] });
      await writeFile(source, seed);
      const file = await taglibs[backend].open(source);
      try {
        file.addPicture(TEST_PICTURES.frontCover);
        file.setProperties({ trackNumber: ["3/12"] });
        await file.saveToFile(first);
        expect(
          new Uint8Array(await readFile(source)),
          "a different-destination save-as never writes the source",
        ).toStrictEqual(seed);
        // The raw 3/12 stays staged; the typed numerator replaces it and
        // inherits the ORIGINAL denominator 10.
        file.tag().setTrack(5);
        await file.saveToFile(second);
      } finally {
        file.dispose();
      }
      for (const [path, expectedTrack] of [
        [first, ["3/12"]],
        [second, ["5/10"]],
      ] as const) {
        const reopened = await taglibs[backend].open(path);
        try {
          expect(
            reopened.properties().trackNumber,
            `the editing baseline is not the save-as destination (${path})`,
          ).toStrictEqual(expectedTrack);
          expect(
            reopened.getPictures().length,
            "the staged picture survives the save-as (no settlement)",
          ).toStrictEqual(1);
        } finally {
          reopened.dispose();
        }
      }
    });
  }

  // Review Important (Critical 3): a partial path handle renders its save
  // from the source path and then overwrites that same path. The retry must
  // not read the truncated destination as its source. Embind-only: a WASI
  // path open is native path mode, whose commit IS the destination write.
  it("[emscripten] a failed destination write keeps the source bytes for retry", async () => {
    const dir = await tempDir();
    const source = join(dir, "source.mp3");
    const seed = await mp3With({ id3v2: [textFrame("TRCK", "3/10")] });
    await writeFile(source, seed);
    const real = getPlatformIO();
    const file = await taglibs.emscripten.open(source, {
      partial: true,
      maxHeaderSize: 8 * 1024,
      maxFooterSize: 8 * 1024,
    });
    let failing = true;
    _setPlatformIOForTesting({
      ...real,
      writeFile: async (path, data) => {
        if (!failing) return real.writeFile(path, data);
        // Simulate a truncated write: the destination keeps only a prefix.
        await real.writeFile(path, data.subarray(0, 256));
        throw new Error("simulated disk full");
      },
    });
    try {
      file.setProperties({ trackNumber: ["3/12"] });
      await expect(file.saveToFile(source)).rejects.toThrow(/disk full/);
      expect(
        (await readFile(source)).length,
        "the destination really was damaged",
      ).toBeLessThan(seed.length);
      failing = false;
      await file.saveToFile(source);
    } finally {
      _setPlatformIOForTesting(real);
      file.dispose();
    }
    const recovered = await readFile(source);
    expect(
      recovered.length,
      "the corrected retry restores the complete file, not the 256-byte prefix",
    ).toBeGreaterThan(10_000);
    const reopened = await taglibs.emscripten.open(recovered);
    try {
      expect(
        reopened.properties().trackNumber,
        "the corrected retry restores the complete destination",
      ).toStrictEqual(["3/12"]);
    } finally {
      reopened.dispose();
    }
  });

  // Review Important (committed-but-unreadable, Embind): a post-commit reload
  // failure must report the COMMIT distinctly, burn the committed intent, and
  // reject stale reads — never leave the record replayable.
  it("[emscripten] a committed-but-unreadable in-place save is reported and burned", async () => {
    const dir = await tempDir();
    const source = join(dir, "source.mp3");
    await writeFile(
      source,
      await mp3With({ id3v2: [textFrame("TRCK", "3/10")] }),
    );
    const file = await taglibs.emscripten.open(source);
    const restore = failSecondLoad(file);
    try {
      file.setProperty("title", "Committed");
      await expect(file.saveToFile()).rejects.toThrow(/saved, but/);
    } finally {
      restore();
    }
    try {
      expect(
        () => file.properties(),
        "stale reads are rejected after a failed committed reload",
      ).toThrow(/reopen the file/);
      expect(
        () => file.getFileBuffer(),
        "the stale buffer is not served as current",
      ).toThrow(/reopen the file/);
    } finally {
      file.dispose();
    }
    const reopened = await taglibs.emscripten.open(source);
    try {
      expect(
        reopened.properties().title,
        "the destination holds the committed bytes",
      ).toStrictEqual(["Committed"]);
    } finally {
      reopened.dispose();
    }
  });

  // Failure 7: settling a partial handle cleared the pending record without
  // refreshing the read projection, so the handle kept reporting the
  // pre-save denominator.
  it("[emscripten] a partial in-place save refreshes the read projection", async () => {
    const dir = await tempDir();
    const source = join(dir, "partial.mp3");
    await writeFile(
      source,
      await mp3With({ id3v2: [textFrame("TRCK", "3/12")] }),
    );
    const file = await taglibs.emscripten.open(source, {
      partial: true,
      maxHeaderSize: 8 * 1024,
      maxFooterSize: 8 * 1024,
    });
    try {
      expect(
        () => file.getFileBuffer(),
        "the loader took the partial branch",
      ).toThrow(/partially loaded/);
      file.setProperties({ totalTracks: ["15"] });
      await file.saveToFile();
      expect(
        file.properties().trackNumber,
        "the committed generation is the settled read projection",
      ).toStrictEqual(["3/15"]);
      // The refreshed projection is what the next edit inherits.
      file.setProperties({ totalTracks: ["18"] });
      await file.saveToFile();
    } finally {
      file.dispose();
    }
    const reopened = await taglibs.emscripten.open(source);
    try {
      expect(
        reopened.properties().trackNumber,
        "the second in-place save layers on the committed numerator",
      ).toStrictEqual(["3/18"]);
    } finally {
      reopened.dispose();
    }
  });
});

/**
 * Review round 7 (Model A): the scalar read's MULTIPLICITY provenance is the
 * selected owner's entry, never the primary-only property map. Writing a
 * multi-value field back as the one string tag() showed is an echo, not a
 * collapse request — even when the value lives in a secondary tag the primary
 * map cannot see.
 */
describe("review round 7: secondary multi-value scalar echo", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a secondary multi-value artist echo keeps the list`, async () => {
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "PrimaryTitle")],
        ape: [apeMulti("ARTIST", ["Alice", "Bob"])],
      });
      const file = await taglibs[backend].open(seed.slice());
      let saved: Uint8Array;
      try {
        expect(
          file.properties().artist,
          "the primary (ID3v2) map has no artist",
        ).toBeUndefined();
        expect(
          file.tag().artist,
          "tag() projects the APE entry's first value",
        ).toStrictEqual("Alice");
        const read = file.tag().artist ?? "";
        expect(read, "the scalar read is non-empty").toStrictEqual("Alice");
        file.tag().setArtist(read);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      expect(
        containsBytes(saved, enc.encode("Alice\0Bob")),
        `${backend}: the echoed value did not collapse the APE list`,
      ).toBe(true);
      const reopened = await taglibs[backend].open(saved);
      try {
        expect(
          reopened.getId3v2Frames().filter((frame) => frame.id === "TPE1"),
          `${backend}: the echo did not broadcast a new ID3v2 frame`,
        ).toHaveLength(0);
        expect(reopened.tag().artist).toStrictEqual("Alice");
      } finally {
        reopened.dispose();
      }
    });
  }
});
