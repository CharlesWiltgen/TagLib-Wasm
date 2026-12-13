/**
 * @fileoverview Property-map writes follow TagLib's documented per-format
 * ownership: `File::setProperties` writes a format-specific tag subset, not
 * every tag in the format's union. The scalar `tag()` setters are NOT property
 * writes: TagLib's `TagUnion::set*` broadcasts them to every tag in the union
 * (`tagunion.cpp:58-66`, `:198-230`), and that behaviour is kept.
 *
 * The subset citations are the pinned TagLib sources (v2.3.2, deadc299):
 *
 *   MPEG     mpegfile.cpp:187-194  ID3v1 if present, then ID3v2 (creates);
 *                                  the APEv2 tag is never written.
 *   FLAC     flacfile.cpp:158-160  Xiph comment only (creates it); embedded
 *                                  ID3v2 and ID3v1 are never written.
 *   WAV      wavfile.cpp:159-163   RIFF INFO and ID3v2 (both always exist).
 *   APE      apefile.cpp:118-124   APEv2 (creates) + ID3v1 if present.
 *   MPC      mpcfile.cpp:111-117   APEv2 (creates) + ID3v1 if present.
 *   WavPack  wavpackfile.cpp:126-132 APEv2 (creates) + ID3v1 if present.
 *   TrueAudio trueaudiofile.cpp:113-119 ID3v2 (creates) + ID3v1 if present.
 *   DSDIFF   dsdifffile.cpp:203-206 ID3v2 only (creates); DIIN is never
 *                                  written.
 *   Ogg*, AIFF, ASF, DSF, MP4, Matroska: one tag (the file's `tag()`), so the
 *   subset is that tag.
 *
 * Every scenario seeds a value in a tag the documented subset does NOT write,
 * performs the property write, saves and reopens. A failure means the delta
 * broadcast to the union instead of following `File::setProperties`.
 */

import { beforeAll, describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { patchFlacComments } from "./test-utils.ts";
import type { PropertyMap } from "../src/types.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

const enc = new TextEncoder();
const decLatin1 = new TextDecoder("latin1");

// --- byte helpers -----------------------------------------------------------

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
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

function id3v2Tag(frames: Uint8Array[]): Uint8Array {
  const body = cat(...frames);
  return cat(
    enc.encode("ID3"),
    new Uint8Array([4, 0, 0]),
    synchsafe(body.length),
    body,
  );
}

/** APEv2 item: 4-byte value size, 4-byte text flags, key NUL, value. */
function apeText(key: string, value: string): Uint8Array {
  const encoded = enc.encode(value);
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, encoded.length, true);
  return cat(head, enc.encode(key), new Uint8Array([0]), encoded);
}

/** Footer-only APEv2 tag (no header). */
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

/** The trailing ID3v1 block, or undefined. */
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

// --- MP3 fixtures -----------------------------------------------------------

interface Mp3Seed {
  readonly id3v2?: Uint8Array[] | undefined;
  readonly ape?: Uint8Array[] | undefined;
  readonly id3v1?: Parameters<typeof id3v1Tag>[0] | undefined;
}

let plainMp3: Uint8Array | undefined;

async function mp3With(seed: Mp3Seed): Promise<Uint8Array> {
  plainMp3 ??= new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const plain = plainMp3;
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

// --- FLAC / DSDIFF fixtures -------------------------------------------------

let dsdiffBase: Uint8Array | undefined;

/** The Task 0 empty-EBML DSDIFF plus a root DIIN chunk (DITI / DIAR). */
function buildDsdiff(title: string, artist: string): Uint8Array {
  if (dsdiffBase === undefined) throw new Error("DSDIFF fixture not loaded");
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
  const out = cat(dsdiffBase, diin);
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

/** DIIN's DITI/DIAR text: 4-byte length + Latin-1 bytes. */
function diinText(bytes: Uint8Array, id: string): string {
  const payload = dsdiffChunk(bytes, id);
  if (payload === undefined) return "";
  const length = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(
    0,
  );
  return decLatin1.decode(payload.subarray(4, 4 + length));
}

// --- WAV fixtures -----------------------------------------------------------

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

/** The text bodies of one ID3v2 frame id inside the WAV's `ID3 ` chunk. */
function riffId3Texts(bytes: Uint8Array, frameId: string): string[] {
  const chunk = riffChunks(bytes).find((entry) => entry.id === "ID3 ");
  if (chunk === undefined) return [];
  const data = chunk.payload;
  const size = (data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9];
  const texts: string[] = [];
  const end = Math.min(10 + size, data.length);
  for (let at = 10; at + 10 <= end;) {
    const id = decLatin1.decode(data.subarray(at, at + 4));
    const frameSize =
      (data[at + 4] << 21) |
      (data[at + 5] << 14) |
      (data[at + 6] << 7) |
      data[at + 7];
    const body = data.subarray(at + 10, at + 10 + frameSize);
    if (id === frameId && body.length > 0) {
      texts.push(
        new TextDecoder().decode(body.subarray(1)).replace(/\0+$/, ""),
      );
    }
    at += 10 + frameSize;
  }
  return texts;
}

/** The same WAV with its RIFF INFO LIST chunk removed. */
function withoutInfo(bytes: Uint8Array): Uint8Array {
  return buildRiff(
    riffChunks(bytes).filter(
      (chunk) =>
        !(
          chunk.id === "LIST" &&
          decLatin1.decode(chunk.payload.subarray(0, 4)) === "INFO"
        ),
    ),
  );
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

// --- the suite --------------------------------------------------------------

let taglibs: Record<Backend, TagLib>;
let wavSeed: Uint8Array;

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
  dsdiffBase = new Uint8Array(
    await readFile("lib/taglib/tests/data/empty10ms.dff"),
  );
});

/** Open, run one write, save, and return the saved bytes. */
async function savedBy(
  backend: Backend,
  seed: Uint8Array,
  write: (file: AudioFile) => void,
): Promise<Uint8Array> {
  const file = await taglibs[backend].open(seed.slice());
  try {
    write(file);
    expect(file.save(), `${backend}: save`).toStrictEqual(true);
    return file.getFileBuffer().slice();
  } finally {
    file.dispose();
  }
}

function reopen(backend: Backend, bytes: Uint8Array): Promise<AudioFile> {
  return taglibs[backend].open(bytes.slice());
}

function mp3Seed(): Mp3Seed {
  return {
    id3v2: [
      textFrame("TIT2", "V2Title"),
      textFrame("TPE1", "V2Artist"),
      textFrame("TRCK", "3"),
    ],
    ape: [
      apeText("TITLE", "ApeTitle"),
      apeText("ARTIST", "ApeArtist"),
      apeText("TRACK", "ApeTrack"),
    ],
    id3v1: {
      title: "V1Title",
      artist: "V1Artist",
      album: "V1Album",
      comment: "V1Comment",
      genre: 17,
      track: 3,
    },
  };
}

describe("property writes follow File::setProperties ownership", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] MPEG: a title property write leaves the APEv2 tag untouched`, async () => {
      // mpegfile.cpp:187-194 — ID3v1 (if present) and ID3v2 only.
      const seed = await mp3With(mp3Seed());
      const saved = await savedBy(backend, seed, (file) =>
        file.setProperties({ title: ["NewTitle"] }),
      );

      expect(
        containsBytes(saved, apeText("TITLE", "ApeTitle")),
        `${backend}: the APEv2 TITLE item is untouched`,
      ).toBe(true);
      expect(
        containsBytes(saved, apeText("TITLE", "NewTitle")),
        `${backend}: the write did not reach APEv2`,
      ).toBe(false);
      expect(
        containsBytes(saved, apeText("ARTIST", "ApeArtist")),
        `${backend}: an unrelated APEv2 item is untouched`,
      ).toBe(true);

      // Both documented owners took the write: ID3v2 (created/written) and
      // the existing ID3v1 tag.
      expect(id3v1Field(id3v1AtEnd(saved), 3, 30)).toStrictEqual("NewTitle");

      const reopened = await reopen(backend, saved);
      try {
        expect(
          reopened.getId3v2Frames("TIT2"),
          `${backend}: ID3v2 TIT2 carries the new title`,
        ).toHaveLength(1);
        expect(reopened.properties().title).toStrictEqual(["NewTitle"]);
        expect(reopened.tag().title).toStrictEqual("NewTitle");
        // The union projection prefers ID3v2's untouched TPE1; the APE item
        // is verified byte-level above (it is not the projection source).
        expect(reopened.tag().artist).toStrictEqual("V2Artist");
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] MPEG: a property clear leaves the APEv2 value`, async () => {
      const seed = await mp3With(mp3Seed());
      const saved = await savedBy(backend, seed, (file) =>
        file.setProperty("artist", ""),
      );

      expect(
        containsBytes(saved, apeText("ARTIST", "ApeArtist")),
        `${backend}: the APEv2 ARTIST value survives a property clear`,
      ).toBe(true);
      expect(
        containsBytes(saved, apeText("TITLE", "ApeTitle")),
        `${backend}: the APEv2 title is not rewritten`,
      ).toBe(true);
      expect(id3v1Field(id3v1AtEnd(saved), 33, 30)).toStrictEqual("");

      const reopened = await reopen(backend, saved);
      try {
        expect(reopened.tag().artist).toStrictEqual("ApeArtist");
        expect(reopened.properties().artist).toBeUndefined();
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] MPEG: a typed setter still broadcasts to the APEv2 tag`, async () => {
      // TagUnion::setTitle (tagunion.cpp:198-201) writes every non-null tag,
      // which is TagLib's rule for the scalar setters.
      const seed = await mp3With(mp3Seed());
      const saved = await savedBy(backend, seed, (file) =>
        file.tag().setTitle("NewTitle"),
      );

      expect(
        containsBytes(saved, apeText("TITLE", "NewTitle")),
        `${backend}: APEv2 TITLE received the typed write`,
      ).toBe(true);
      expect(id3v1Field(id3v1AtEnd(saved), 3, 30)).toStrictEqual("NewTitle");
    });

    it(`[${backend}] MPEG: a TRACKNUMBER property write leaves the APEv2 TRACK item`, async () => {
      const seed = await mp3With(mp3Seed());
      const saved = await savedBy(backend, seed, (file) =>
        file.setProperties({ trackNumber: ["7"] }),
      );

      expect(
        containsBytes(saved, apeText("TRACK", "ApeTrack")),
        `${backend}: the APEv2 TRACK item is untouched`,
      ).toBe(true);
      const reopened = await reopen(backend, saved);
      try {
        expect(reopened.properties().trackNumber).toStrictEqual(["7"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] MPEG: a typed setTrack still broadcasts to the APEv2 tag`, async () => {
      const seed = await mp3With(mp3Seed());
      const saved = await savedBy(backend, seed, (file) =>
        file.tag().setTrack(9),
      );

      expect(
        containsBytes(saved, apeText("TRACK", "9")),
        `${backend}: APEv2 TRACK received the typed write`,
      ).toBe(true);
    });

    it(`[${backend}] FLAC: a title property write leaves the embedded ID3v2 tag untouched`, async () => {
      // flacfile.cpp:158-160 — xiphComment(true) only.
      const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const seed = cat(
        id3v2Tag([textFrame("TIT2", "Id3 Title")]),
        patchFlacComments(flac, [["TITLE", "XiphTitle"]], ["TITLE"]),
      );
      const saved = await savedBy(backend, seed, (file) =>
        file.setProperties({ title: ["NewTitle"] }),
      );

      expect(
        containsBytes(saved, enc.encode("Id3 Title")),
        `${backend}: the embedded ID3v2 TIT2 is untouched`,
      ).toBe(true);
      expect(
        containsBytes(saved, enc.encode("TITLE=NewTitle")),
        `${backend}: the Xiph TITLE received the write`,
      ).toBe(true);

      const reopened = await reopen(backend, saved);
      try {
        expect(reopened.properties().title).toStrictEqual(["NewTitle"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] FLAC: a typed setTitle still broadcasts to the embedded ID3v2 tag`, async () => {
      const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const seed = cat(
        id3v2Tag([textFrame("TIT2", "Id3 Title")]),
        patchFlacComments(flac, [["TITLE", "XiphTitle"]], ["TITLE"]),
      );
      const saved = await savedBy(backend, seed, (file) =>
        file.tag().setTitle("NewTitle"),
      );

      expect(
        containsBytes(saved, enc.encode("Id3 Title")),
        `${backend}: the typed write reached the embedded ID3v2 TIT2`,
      ).toBe(false);
      expect(
        containsBytes(saved, enc.encode("TITLE=NewTitle")),
        `${backend}: the Xiph TITLE also received it`,
      ).toBe(true);
    });

    it(`[${backend}] DSDIFF: a title property write leaves the DIIN chunk untouched`, async () => {
      // dsdifffile.cpp:203-206 — ID3v2Tag(true) only; DIIN is never written.
      const saved = await savedBy(
        backend,
        buildDsdiff("DiinTitle", "DiinArtist"),
        (file) => file.setProperties({ title: ["NewTitle"] }),
      );

      expect(
        diinText(saved, "DITI"),
        `${backend}: DIIN DITI is untouched`,
      ).toStrictEqual("DiinTitle");
      expect(
        diinText(saved, "DIAR"),
        `${backend}: DIIN DIAR is untouched`,
      ).toStrictEqual("DiinArtist");

      const reopened = await reopen(backend, saved);
      try {
        expect(reopened.properties().title).toStrictEqual(["NewTitle"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] DSDIFF: a typed setTitle still broadcasts to DIIN`, async () => {
      const saved = await savedBy(
        backend,
        buildDsdiff("DiinTitle", "DiinArtist"),
        (file) => file.tag().setTitle("NewTitle"),
      );
      expect(
        diinText(saved, "DITI"),
        `${backend}: DIIN DITI received the typed write`,
      ).toStrictEqual("NewTitle");
    });

    it(`[${backend}] WAV: a property write reaches both documented tags (INFO + ID3v2)`, async () => {
      // wavfile.cpp:159-163 — InfoTag() and ID3v2Tag(), both always present.
      const saved = await savedBy(backend, wavSeed, (file) =>
        file.setProperties({ artist: ["NewArtist"] }),
      );
      const info = infoFields(saved);
      expect(
        info.IART,
        `${backend}: RIFF INFO IART received the write`,
      ).toStrictEqual("NewArtist");
      expect(
        info.INAM,
        `${backend}: an unrelated INFO field is untouched`,
      ).toStrictEqual(infoFields(wavSeed).INAM);
      expect(
        riffId3Texts(saved, "TPE1"),
        `${backend}: the actual ID3v2 TPE1 frame received the write`,
      ).toStrictEqual(["NewArtist"]);
    });

    it(`[${backend}] WAV: nonbasic property writes use the documented INFO IDs`, async () => {
      // infotag.cpp:171-195 maps COMPOSER/COPYRIGHT/BPM to IMUS/ICOP/IBPM;
      // wavfile.cpp:159-163 passes the whole map to both tags.
      const saved = await savedBy(backend, wavSeed, (file) =>
        file.setProperties({
          composer: ["NewComposer"],
          copyright: ["NewCopyright"],
          bpm: ["120"],
        }),
      );
      const info = infoFields(saved);
      expect(info.IMUS, `${backend}: COMPOSER -> IMUS`).toStrictEqual(
        "NewComposer",
      );
      expect(info.ICOP, `${backend}: COPYRIGHT -> ICOP`).toStrictEqual(
        "NewCopyright",
      );
      expect(info.IBPM, `${backend}: BPM -> IBPM`).toStrictEqual("120");
      expect(
        riffId3Texts(saved, "TCOM"),
        `${backend}: ID3v2 TCOM`,
      ).toStrictEqual(["NewComposer"]);
      expect(
        riffId3Texts(saved, "TCOP"),
        `${backend}: ID3v2 TCOP`,
      ).toStrictEqual(["NewCopyright"]);
      expect(
        riffId3Texts(saved, "TBPM"),
        `${backend}: ID3v2 TBPM`,
      ).toStrictEqual(["120"]);
    });

    it(`[${backend}] WAV: a track write creates the INFO tag when no LIST exists`, async () => {
      // wavfile.cpp:289-293 always creates the Info object; save() writes the
      // LIST chunk once it holds a value (wavfile.cpp:222-225).
      const saved = await savedBy(backend, withoutInfo(wavSeed), (file) =>
        file.setProperties({ trackNumber: ["5"] }),
      );
      expect(
        infoFields(saved).IPRT,
        `${backend}: the created INFO tag carries IPRT`,
      ).toStrictEqual("5");
      expect(
        riffId3Texts(saved, "TRCK"),
        `${backend}: ID3v2 TRCK also received the write`,
      ).toStrictEqual(["5"]);
    });

    it(`[${backend}] MPEG: a later property write keeps the earlier typed broadcast`, async () => {
      // TagUnion::setTitle("TypedTitle") broadcasts to ID3v2, APEv2 and
      // ID3v1; File::setProperties({title:"PropertyTitle"}) writes ID3v2 and
      // ID3v1 only (mpegfile.cpp:187-194). APEv2 must keep the typed value.
      const saved = await savedBy(backend, await mp3With(mp3Seed()), (file) => {
        file.tag().setTitle("TypedTitle");
        file.setProperty("title", "PropertyTitle");
      });
      expect(
        containsBytes(saved, enc.encode("TypedTitle")),
        `${backend}: the APEv2 tag kept the earlier broadcast`,
      ).toBe(true);
      expect(
        containsBytes(saved, enc.encode("ApeTitle")),
        `${backend}: the old APEv2 value was replaced`,
      ).toBe(false);
      expect(
        id3v1Field(id3v1AtEnd(saved), 3, 30),
        `${backend}: ID3v1 followed the property write`,
      ).toStrictEqual("PropertyTitle");
      const reopened = await reopen(backend, saved);
      try {
        expect(
          reopened.properties().title,
          `${backend}: ID3v2 followed the property write`,
        ).toStrictEqual(["PropertyTitle"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] FLAC: a later property write keeps the embedded ID3v2 broadcast`, async () => {
      // TagUnion::setTitle broadcasts to Xiph, embedded ID3v2 and ID3v1;
      // File::setProperties writes the Xiph comment only (flacfile.cpp:158-160).
      const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
      const seed = cat(
        id3v2Tag([textFrame("TIT2", "Id3Title")]),
        patchFlacComments(flac, [["TITLE", "XiphTitle"]], ["TITLE"]),
      );
      const saved = await savedBy(backend, seed, (file) => {
        file.tag().setTitle("TypedTitle");
        file.setProperty("title", "PropertyTitle");
      });
      expect(
        containsBytes(saved, enc.encode("TITLE=PropertyTitle")),
        `${backend}: Xiph took the property write`,
      ).toBe(true);
      expect(
        containsBytes(saved, enc.encode("TypedTitle")),
        `${backend}: the embedded ID3v2 kept the typed broadcast`,
      ).toBe(true);
      expect(
        containsBytes(saved, enc.encode("Id3Title")),
        `${backend}: the embedded ID3v2 value was replaced`,
      ).toBe(false);
    });

    it(`[${backend}] DSDIFF: a later property write keeps the DIIN broadcast`, async () => {
      // TagUnion::setTitle broadcasts to ID3v2 and DIIN; File::setProperties
      // writes ID3v2 only (dsdifffile.cpp:203-206). DIIN keeps the typed value.
      const saved = await savedBy(
        backend,
        buildDsdiff("DiinTitle", "DiinArtist"),
        (file) => {
          file.tag().setTitle("TypedTitle");
          file.setProperty("title", "PropertyTitle");
        },
      );
      expect(
        diinText(saved, "DITI"),
        `${backend}: DIIN kept the typed broadcast`,
      ).toStrictEqual("TypedTitle");
      const reopened = await reopen(backend, saved);
      try {
        expect(
          reopened.properties().title,
          `${backend}: ID3v2 took the property write`,
        ).toStrictEqual(["PropertyTitle"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] MPEG: setProperties({track}) follows File::setProperties scope`, async () => {
      // The synthetic typed numerator is provenance, not a broadcast: only
      // tag().setTrack() is TagUnion::set*. APEv2 is never a property owner.
      const saved = await savedBy(backend, await mp3With(mp3Seed()), (file) => {
        file.setProperties({ track: ["7"], totalTracks: ["10"] });
      });
      expect(
        containsBytes(saved, enc.encode("ApeTrack")),
        `${backend}: the APEv2 track item is untouched`,
      ).toBe(true);
      const reopened = await reopen(backend, saved);
      try {
        expect(
          reopened.properties().trackNumber,
          `${backend}: ID3v2 TRCK folded the components`,
        ).toStrictEqual(["7/10"]);
      } finally {
        reopened.dispose();
      }
    });
  }

  // Single-tag formats: File::setProperties forwards to the one tag, so a
  // property write lands in the file's own tag on both backends.
  const singleTag: Array<[string, string, PropertyMap]> = [
    ["ogg (Vorbis)", FIXTURE_PATH.ogg, { title: ["OwnTitle"] }],
    [
      "aiff",
      resolve("tests/test-files/aiff/kiss-snippet.aiff"),
      { title: ["OwnTitle"] },
    ],
    ["wav-pack (APEv2 family)", FIXTURE_PATH.wv, { title: ["OwnTitle"] }],
    ["trueaudio", FIXTURE_PATH.tta, { title: ["OwnTitle"] }],
    ["wma (ASF)", FIXTURE_PATH.wma, { title: ["OwnTitle"] }],
    ["m4a (MP4)", FIXTURE_PATH.m4a, { title: ["OwnTitle"] }],
    ["mka (Matroska)", FIXTURE_PATH.mka, { title: ["OwnTitle"] }],
  ];
  for (const backend of BACKENDS) {
    for (const [name, path, update] of singleTag) {
      it(`[${backend}] ${name}: the property write lands in the file's tag`, async () => {
        const seed = new Uint8Array(await readFile(path));
        const saved = await savedBy(backend, seed, (file) =>
          file.setProperties(update),
        );
        const reopened = await reopen(backend, saved);
        try {
          expect(reopened.properties().title).toStrictEqual(["OwnTitle"]);
        } finally {
          reopened.dispose();
        }
      });
    }
  }
});
