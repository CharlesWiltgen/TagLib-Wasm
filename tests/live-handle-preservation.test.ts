/**
 * Saved-byte preservation on the live-handle model, both backends.
 *
 * The five scenarios ported from the live-handle spike
 * (.worktrees/spike-live-handle/tests/live-handle-spike.test.ts), driven
 * through the public API this time: open, edit with TagLib's own setters,
 * save, inspect the bytes. Each one guards a case where a save used to
 * rewrite or drop metadata the caller never touched:
 *
 *  1. MPEG: a title edit leaves APEv2's artist and ID3v1's fields intact.
 *  2. WAV:  a read-back save keeps the RIFF INFO fields.
 *  3. FLAC: an embedded ID3v2 is not flattened into a Vorbis COMMENT.
 *  4. MPEG: a 30-byte ID3v1.0 comment is not truncated by a title edit.
 *  5. MPEG: a no-op save keeps the ID3v1 genre beside a hidden numeric TCON.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { supportsExnref } from "../src/runtime/detector.ts";
import { recordEdits, type RecordedEdit } from "../src/taglib/partial-edits.ts";
import type { TagLibModule, WasmFileHandle } from "../src/wasm.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const enc = new TextEncoder();
const decLatin1 = new TextDecoder("latin1");
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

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
    if (value !== undefined)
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

/** The audio bytes alone: no leading ID3v2 tag and no trailing ID3v1 block. */
function audioOnly(bytes: Uint8Array): Uint8Array {
  let out = bytes;
  if (out.length >= 10 && decLatin1.decode(out.subarray(0, 3)) === "ID3") {
    const size = (out[6] << 21) | (out[7] << 14) | (out[8] << 7) | out[9];
    out = out.subarray(10 + size);
  }
  if (id3v1AtEnd(out) !== undefined) out = out.subarray(0, out.length - 128);
  return out;
}

/** The offset of an atom's 4-byte type within MP4 bytes, or -1. */
function findAtomType(bytes: Uint8Array, type: string): number {
  const needle = enc.encode(type);
  for (let i = 4; i + 8 <= bytes.length; i++) {
    if (needle.every((byte, j) => bytes[i + j] === byte)) return i;
  }
  return -1;
}

/**
 * Zero `mvhd`'s movie duration. The file still parses, but MP4's QuickTime
 * chapter writer refuses ("Could not determine file duration") AFTER the tag
 * data has already been written — the failed-save state a stale handle must
 * never be reused in.
 */
function zeroMovieDuration(bytes: Uint8Array): Uint8Array {
  const out = bytes.slice();
  const at = findAtomType(out, "mvhd");
  if (at < 0) throw new Error("fixture has no mvhd atom");
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  if (out[at + 4] === 1) {
    view.setUint32(at + 28, 0);
    view.setUint32(at + 32, 0);
  } else {
    view.setUint32(at + 20, 0);
  }
  return out;
}

// --- fixtures ---------------------------------------------------------------

interface Mp3Seed {
  readonly id3v2?: Uint8Array[];
  readonly ape?: Uint8Array[];
  readonly id3v1?: Parameters<typeof id3v1Tag>[0];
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

interface RiffChunk {
  readonly id: string;
  readonly payload: Uint8Array;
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
    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, chunk.payload.length, true);
    parts.push(enc.encode(chunk.id), size, chunk.payload);
    if (chunk.payload.length % 2) parts.push(new Uint8Array(1));
  }
  const body = cat(...parts);
  const header = new Uint8Array(4);
  new DataView(header.buffer).setUint32(0, body.length, true);
  return cat(enc.encode("RIFF"), header, enc.encode("WAVE"), body);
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
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, encoded.length, true);
    parts.push(enc.encode(fieldId), length, encoded);
    if (encoded.length % 2) parts.push(new Uint8Array(1));
    at += 8 + size + (size % 2);
  }
  chunks[index] = { id: "LIST", payload: cat(...parts) };
  return buildRiff(chunks);
}

// --- cases ------------------------------------------------------------------

const taglibs = {} as Record<Backend, TagLib>;

for (const backend of BACKENDS) {
  describe(`saved-byte preservation [${backend}]`, () => {
    it("MPEG: a title edit leaves APEv2's artist and ID3v1's fields intact", async () => {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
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
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        expect(file.tag().title).toStrictEqual("V2Title");
        file.tag().setTitle("NewTitle");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }

      expect(
        containsBytes(saved, apeText("ARTIST", "ApeArtist")),
        "APEv2 ARTIST is untouched",
      ).toBe(true);

      const v1 = id3v1AtEnd(saved);
      expect(id3v1Field(v1, 33, 30), "ID3v1 artist").toStrictEqual("V1Artist");
      expect(id3v1Field(v1, 63, 30), "ID3v1 album").toStrictEqual("V1Album");
      expect(id3v1Field(v1, 97, 28), "ID3v1 comment").toStrictEqual(
        "V1Comment",
      );
      expect(v1?.[127], "ID3v1 genre").toStrictEqual(17);
    });

    it("WAV: a read-back save keeps the RIFF INFO title", async () => {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const seed = patchInfoField(
        new Uint8Array(await readFile(FIXTURE_PATH.wav)),
        "IART",
        "InfoArtist",
      );
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      let title: string | undefined;
      try {
        title = file.tag().title;
        expect(title?.length ?? 0).toBeGreaterThan(0);
        file.tag().setTitle(title ?? "");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const info = infoFields(saved);
      expect(info.IART, "INFO IART is untouched").toStrictEqual("InfoArtist");
      expect(info.INAM, "INFO INAM is the read title").toStrictEqual(title);
    });

    it("WAV: RIFF INFO, which has no field for a total, keeps it in the number", async () => {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const fixture = new Uint8Array(await readFile(FIXTURE_PATH.wav));
      const seed = buildRiff(
        riffChunks(fixture)
          .filter((chunk) => chunk.id !== "id3 ")
          .map((chunk) => ({
            id: chunk.id,
            payload:
              chunk.id === "LIST"
                ? enc.encode(
                    decLatin1.decode(chunk.payload).replace("ITRK", "IPRT"),
                  )
                : chunk.payload,
          })),
      );
      const track = async (edit: (file: AudioFile) => void) => {
        const file = await taglibs[backend].open(
          patchInfoField(seed, "IPRT", "3/9"),
        );
        try {
          edit(file);
          file.save();
          return infoFields(file.getFileBuffer()).IPRT;
        } finally {
          file.dispose();
        }
      };
      expect({
        total: await track((file) => file.setProperty("totalTracks", "10")),
        both: await track((file) =>
          file.setProperties({ trackNumber: ["4"], totalTracks: ["10"] }),
        ),
        inTurn: await track((file) => {
          file.setProperty("trackNumber", "4");
          file.setProperty("totalTracks", "10");
        }),
        none: await track((file) => file.removeProperty("totalTracks")),
      }).toStrictEqual({
        total: "3/10",
        both: "4/10",
        inTurn: "4/10",
        none: "3",
      });
    });

    it("FLAC: an embedded ID3v2 is not flattened into a Vorbis COMMENT", async () => {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const seed = await flacWithPrependedId3([
        textFrame("TPE1", "Id3 Artist"),
        frame(
          "COMM",
          cat(
            new Uint8Array([3]),
            enc.encode("eng"),
            enc.encode("iTunNORM\0"),
            enc.encode("00000NORM"),
          ),
        ),
      ]);
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setTitle("NewTitle");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(containsBytes(saved, enc.encode("iTunNORM"))).toBe(true);
      expect(
        containsBytes(saved, enc.encode("00000NORM")),
        "the described COMM payload survives",
      ).toBe(true);
      expect(
        containsBytes(saved, enc.encode("COMMENT=00000NORM")),
        "the frame was not flattened into a plain COMMENT",
      ).toBe(false);
      expect(
        containsBytes(saved, enc.encode("TITLE=NewTitle")),
        "the Xiph TITLE received the edit",
      ).toBe(true);
    });

    it("MPEG: a 30-byte ID3v1.0 comment is not truncated by a title edit", async () => {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "OldTitle")],
        id3v1: { title: "NewTitle", comment30 },
      });
      const before = id3v1AtEnd(seed);
      expect(before?.[125], "seed is v1.0 (no NUL in the comment)").not.toBe(0);
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setTitle("NewTitle");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        id3v1AtEnd(saved),
        "the whole trailing ID3v1 block is byte-identical",
      ).toStrictEqual(before);
    });

    it("MPEG: an unrelated edit keeps the ID3v1 genre beside a hidden numeric TCON", async () => {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const seed = await mp3With({
        id3v2: [
          textFrame("TIT2", "Song"),
          frame("TCON", cat(new Uint8Array([3]), enc.encode("200"))),
        ],
        id3v1: { title: "Song", comment: "V1C", genre: 17 },
      });
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.setProperty("composer", "Edited");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(saved[saved.length - 1], "ID3v1 genre").toStrictEqual(17);
      expect(
        containsBytes(saved, cat(new Uint8Array([3]), enc.encode("200"))),
        "the numeric TCON frame survives",
      ).toBe(true);
    });

    // An explicit removal strips the trailing TAG block, so the v1.0 comment
    // capture that protects a title edit must not be written back into the
    // audio where the block used to be.
    it("MPEG: an explicit ID3v1 removal leaves the audio byte-identical", async () => {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "OldTitle")],
        id3v1: { comment30: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123", genre: 17 },
      });
      const audio = audioOnly(seed);
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setTitle("NewTitle");
        expect(file.save({ id3v1: "remove" })).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(id3v1AtEnd(saved), "the ID3v1 block is removed").toBeUndefined();
      expect(
        audioOnly(saved),
        "no captured comment bytes may land in the audio",
      ).toStrictEqual(audio);
    });

    it("MP4: a failed save settles the handle instead of exposing mutated bytes", async () => {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const seed = zeroMovieDuration(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      const file = await taglibs[backend].open(seed);
      try {
        file.tag().setTitle("Edited");
        file.setChapters([{ startTimeMs: 0, title: "Chapter" }]);
        // The QuickTime chapter write fails on a zero-duration movie.
        expectThrows(() => file.save(), "SAVE_FAILED");
        // The failed save already wrote tag data into the stream. That
        // half-written, stale-ilst state must never be served or reused.
        expect(
          () => file.getFileBuffer(),
          "no bytes from a failed save",
        ).toThrow();
      } finally {
        file.dispose();
      }
    });

    // The v1.0 comment restore must stand down when the caller changes the
    // comment (v1.1's 28+NUL+track layout is the correct output then). Pinned
    // separately from the title-edit case: a restore that always fires would
    // silently undo the caller's comment write.
    it("MPEG: a comment edit replaces the v1.0 comment instead of being restored", async () => {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "OldTitle")],
        id3v1: {
          title: "NewTitle",
          comment30: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123",
          genre: 17,
        },
      });
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setComment("brand new comment");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(id3v1Field(id3v1AtEnd(saved), 97, 30)).toStrictEqual(
        "brand new comment",
      );
    });

    // The preservation decision belongs to the FIELD, not to ID3v2's value:
    // an explicit COMMENT clear leaves ID3v2's comment empty (it already was),
    // so a comparison against ID3v2 cannot see it. Treat the edit as an edit.
    it("MPEG: an explicit comment clear is not undone by the v1.0 restore", async () => {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const seed = await mp3With({
        id3v2: [textFrame("TIT2", "OldTitle")],
        id3v1: {
          title: "OldTitle",
          comment30: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123",
          genre: 17,
        },
      });
      const file = await taglibs[backend].open(seed);
      let saved: Uint8Array;
      try {
        file.removeProperty("COMMENT");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        id3v1Field(id3v1AtEnd(saved), 97, 30),
        "the cleared 30-byte comment stays clear",
      ).toStrictEqual("");
    });
  });
}

describe("cross-backend ID3v1 preservation parity", () => {
  it("a total-only TRACKTOTAL write preserves the 30-byte ID3v1.0 comment identically on both backends", async () => {
    const comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
    const seed = await mp3With({
      id3v2: [textFrame("TIT2", "OldTitle")],
      id3v1: { title: "OldTitle", comment30, genre: 17 },
    });
    const blocks = {} as Record<Backend, Uint8Array>;
    const savedBytes = {} as Record<Backend, Uint8Array>;
    for (const backend of BACKENDS) {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const file = await taglibs[backend].open(seed.slice());
      try {
        file.setProperties({ TRACKTOTAL: ["12"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const bytes = file.getFileBuffer();
        const block = id3v1AtEnd(bytes);
        expect(block, `${backend}: ID3v1 block is present`).toBeDefined();
        blocks[backend] = block!;
        savedBytes[backend] = bytes.slice();
      } finally {
        file.dispose();
      }
    }
    expect(blocks.wasi).toStrictEqual(blocks.emscripten);
    expect(
      id3v1Field(blocks.wasi, 97, 30),
      "the untouched v1.0 comment survives as 30 bytes",
    ).toStrictEqual(comment30);
    // The total-only write must actually have persisted (not just preserved
    // the comment): no numerator existed, so the pair encodes as 0/12.
    for (const backend of BACKENDS) {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const reopened = await taglibs[backend].open(savedBytes[backend]);
      try {
        expect(
          reopened.properties().trackNumber,
          `${backend}: total persisted into the combined track field`,
        ).toStrictEqual(["0/12"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it("a TRACKTOTAL write over TRCK 0/10 keeps the numerator and v1.0 comment", async () => {
    const comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
    const seed = await mp3With({
      id3v2: [textFrame("TRCK", "0/10"), textFrame("TIT2", "OldTitle")],
      id3v1: { title: "OldTitle", comment30, genre: 17 },
    });
    for (const backend of BACKENDS) {
      taglibs[backend] ??= await TagLib.initialize({ forceWasmType: backend });
      const file = await taglibs[backend].open(seed.slice());
      let block: Uint8Array | undefined;
      try {
        file.setProperties({ TRACKTOTAL: ["12"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        const props = file.properties();
        expect(
          props.trackNumber,
          `${backend}: total persisted with the existing numerator`,
        ).toStrictEqual(["0/12"]);
        block = id3v1AtEnd(file.getFileBuffer());
      } finally {
        file.dispose();
      }
      expect(block, `${backend}: ID3v1 block present`).toBeDefined();
      expect(block?.length, `${backend}: full 128-byte block`).toStrictEqual(
        128,
      );
      expect(
        id3v1Field(block, 97, 30),
        `${backend}: v1.0 comment preserved`,
      ).toStrictEqual(comment30);
    }
  });

  it("a typed setTrack writes identical ID3v1 bytes on both backends", async () => {
    const comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
    const seed = await mp3With({
      id3v2: [textFrame("TRCK", "5"), textFrame("TIT2", "OldTitle")],
      id3v1: { title: "OldTitle", comment30, genre: 17 },
    });
    const before = id3v1AtEnd(seed);
    expect(before?.[125], "seed is v1.0 (no NUL in the comment)").not.toBe(0);
    const blocksAfter = async (track: number) => {
      const blocks = {} as Record<Backend, Uint8Array>;
      for (const backend of BACKENDS) {
        taglibs[backend] ??= await TagLib.initialize({
          forceWasmType: backend,
        });
        const file = await taglibs[backend].open(seed.slice());
        try {
          file.tag().setTrack(track);
          expect(file.save()).toStrictEqual(true);
          const block = id3v1AtEnd(file.getFileBuffer());
          expect(block, `${backend}: ID3v1 block is present`).toBeDefined();
          blocks[backend] = block!;
        } finally {
          file.dispose();
        }
      }
      return blocks;
    };
    // The track as it was read is no edit (ADR-012): the comment stays whole.
    expect(await blocksAfter(5)).toStrictEqual({
      wasi: before,
      emscripten: before,
    });
    const blocks = await blocksAfter(6);
    expect(blocks.wasi).toStrictEqual(blocks.emscripten);
    // The named TRACKNUMBER edit legitimately reshapes the 30-byte v1.0
    // comment into the v1.1 28+NUL+track layout, exactly as WASI already did.
    expect(blocks.wasi[125], "v1.1 comment terminator").toStrictEqual(0);
    expect(blocks.wasi[126], "v1.1 track byte").toStrictEqual(6);
    expect(blocks.wasi[127], "ID3v1 genre is preserved").toStrictEqual(17);
  });
});

// Native settlement drops the parsed file after a failed save. The JS side
// must drop the projection with it: a cached read or a scalar setter that
// still "works" is editing a file that no longer exists in the module.
for (const backend of BACKENDS) {
  describe.skipIf(!supportsExnref())(
    `failed-save settlement [${backend}]`,
    () => {
      it("invalidates the cached projection and propagates setter failures", async () => {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        const seed = zeroMovieDuration(
          new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
        );
        const file = await taglib.open(seed);
        try {
          file.tag().setTitle("Edited");
          const retained = file.tag();
          file.setChapters([{ startTimeMs: 0, title: "Chapter" }]);
          // Refresh the read cache BEFORE the failing save: the settlement
          // must drop a cache that would otherwise answer every later read.
          expect(
            file.properties().title,
            "the cache is current before the save",
          ).toStrictEqual(["Edited"]);
          // The QuickTime chapter write fails on a zero-duration movie.
          expectThrows(() => file.save(), "SAVE_FAILED");
          expect(file.isValid()).toStrictEqual(false);
          expect(
            () => file.properties(),
            "the stale projection must not be served",
          ).toThrow();
          expect(
            () => retained.title,
            "a retained tag facade must not serve stale values after invalidation",
          ).toThrow();
          expect(
            () => file.tag().setTitle("Again"),
            "a setter on the invalidated handle must fail loudly",
          ).toThrow();
          expect(
            () => file.setProperty("ARTIST", "Again"),
            "a direct property write on the invalidated handle must fail",
          ).toThrow();
        } finally {
          file.dispose();
        }
      });

      it("does not record a rejected partial edit", async () => {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        // TagLib keeps its module private on the instance; the raw handle
        // factory is needed here to wrap a handle directly in the recorder.
        const internal = taglib as unknown as { module: TagLibModule };
        const module = internal.module;
        const handle = module.createFileHandle() as unknown as WasmFileHandle;
        const seed = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
        expect(handle.loadFromBuffer(seed)).toStrictEqual(true);
        const edits: RecordedEdit[] = [];
        const recorded = recordEdits(handle, edits);
        try {
          handle.invalidate?.();
          expect(
            () => recorded.setProperty("TITLE", "After invalidation"),
            `${backend}: rejected edit must throw, not return void`,
          ).toThrow();
          expect(
            edits,
            `${backend}: the rejected operation is not journaled`,
          ).toStrictEqual([]);
        } finally {
          handle.destroy();
        }
      });
    },
  );
}

describe.skipIf(!supportsExnref())("live handle open errors [wasi]", () => {
  it("keeps the native open failure instead of overwriting it with a bad handle", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "wasi" });
    const garbage = new Uint8Array(2048);
    for (let i = 0; i < garbage.length; i++) garbage[i] = (i * 17 + 123) % 256;
    const error = await expectRejects(
      async () => await taglib.open(garbage),
      "INVALID_FORMAT",
    );
    // The open's own error reaches the caller, with the input context the open
    // call attached — not a later `bad handle` from state encoding.
    expect(error.message).toContain(`${garbage.length} bytes`);
    expect(error.message).not.toContain("live handle");
  });
});
