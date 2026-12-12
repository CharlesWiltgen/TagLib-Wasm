/**
 * @fileoverview Secondary-tag fallbacks (taglib-fs46).
 *
 * TagLib's tag union reports the FIRST non-empty tag's PropertyMap, while its
 * scalar accessors fall back per field across the union (TagUnion::title()).
 * `tag()` is a projection of the property map, so a value that lives only in a
 * secondary tag (RIFF INFO, APEv2) must be merged into the read map. Without
 * the merge it reads empty and a read-back save erases it. Matroska segment
 * titles are container metadata and stay out of the map on purpose: they are
 * not tag fields and no tag API can clear them.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

const latin1 = new TextDecoder("latin1");
const text = new TextEncoder();
const ascii = (b: Uint8Array, o: number, n: number) =>
  latin1.decode(b.subarray(o, o + n));
const asciiIndex = (hay: Uint8Array, needle: string): number => {
  const n = text.encode(needle);
  outer: for (let i = 0; i + n.length <= hay.length; i++) {
    for (let j = 0; j < n.length; j++) if (hay[i + j] !== n[j]) continue outer;
    return i;
  }
  return -1;
};
const u32le = (b: Uint8Array, o: number) =>
  (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u32be = (b: Uint8Array, o: number) =>
  ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const synchsafe = (b: Uint8Array, o: number) =>
  (b[o] << 21) | (b[o + 1] << 14) | (b[o + 2] << 7) | b[o + 3];
const putU32le = (b: Uint8Array, o: number, n: number) => {
  b[o] = n & 255;
  b[o + 1] = (n >> 8) & 255;
  b[o + 2] = (n >> 16) & 255;
  b[o + 3] = (n >> 24) & 255;
};
const putSynchsafe = (b: Uint8Array, o: number, n: number) => {
  b[o] = (n >> 21) & 127;
  b[o + 1] = (n >> 14) & 127;
  b[o + 2] = (n >> 7) & 127;
  b[o + 3] = n & 127;
};

type RiffChunk = { id: string; data: Uint8Array };

/**
 * The WAV fixture with its ID3v2 TIT2 frame removed, leaving the RIFF INFO
 * INAM as the file's only title. This is the shape TagLib's accessors read
 * through the tag union and a first-tag-only PropertyMap does not.
 */
function wavWithoutId3v2Title(wav: Uint8Array): Uint8Array {
  if (ascii(wav, 0, 4) !== "RIFF" || ascii(wav, 8, 4) !== "WAVE") {
    throw new Error("fixture: not a RIFF/WAVE file");
  }
  const chunks: RiffChunk[] = [];
  for (let o = 12; o + 8 <= wav.length;) {
    const id = ascii(wav, o, 4);
    const size = u32le(wav, o + 4);
    chunks.push({ id, data: wav.slice(o + 8, o + 8 + size) });
    o += 8 + size + (size % 2);
  }

  const id3 = chunks.find((c) => c.id === "id3 ");
  const list = chunks.find((c) => c.id === "LIST");
  if (!id3 || !list) throw new Error("fixture: expected id3 and LIST chunks");
  if (ascii(list.data, 0, 4) !== "INFO" || asciiIndex(list.data, "INAM") < 0) {
    throw new Error("fixture: expected INFO INAM to carry the title");
  }
  const tag = id3.data;
  if (ascii(tag, 0, 3) !== "ID3") throw new Error("fixture: no ID3v2 tag");
  const version = tag[3];
  const tagSize = synchsafe(tag, 6);
  const kept: Uint8Array[] = [];
  let removed = false;
  for (let o = 10; o + 10 <= 10 + tagSize;) {
    const id = ascii(tag, o, 4);
    if (id === "\0\0\0\0") break;
    const size = version >= 4 ? synchsafe(tag, o + 4) : u32be(tag, o + 4);
    const frame = tag.slice(o, o + 10 + size);
    if (id === "TIT2") removed = true;
    else kept.push(frame);
    o += 10 + size;
  }
  if (!removed) throw new Error("fixture: expected an ID3v2 TIT2 frame");

  const body = kept.reduce((n, f) => n + f.length, 0);
  const newTag = new Uint8Array(10 + body);
  newTag.set(tag.subarray(0, 10), 0);
  putSynchsafe(newTag, 6, body);
  let at = 10;
  for (const frame of kept) {
    newTag.set(frame, at);
    at += frame.length;
  }
  id3.data = newTag;

  const total = chunks.reduce(
    (n, c) => n + 8 + c.data.length + (c.data.length % 2),
    12,
  );
  const out = new Uint8Array(total);
  out.set(text.encode("RIFF"), 0);
  putU32le(out, 4, total - 8);
  out.set(text.encode("WAVE"), 8);
  let o = 12;
  for (const chunk of chunks) {
    out.set(text.encode(chunk.id), o);
    putU32le(out, o + 4, chunk.data.length);
    out.set(chunk.data, o + 8);
    o += 8 + chunk.data.length + (chunk.data.length % 2);
  }
  return out;
}

describe("secondary-tag reads", () => {
  it("reads an INFO-only title and keeps it through a read-back save on both backends", async () => {
    const wav = wavWithoutId3v2Title(
      new Uint8Array(await readFile(FIXTURE_PATH.wav)),
    );
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(wav.slice());
      expect(file.properties().title, `${backend}: properties()`).toStrictEqual(
        ["Kiss"],
      );
      expect(file.tag().title, `${backend}: tag()`).toStrictEqual("Kiss");
      file.tag().setTitle(file.tag().title ?? "");
      expect(file.save(), `${backend}: save`).toStrictEqual(true);
      const saved = file.getFileBuffer();
      file.dispose();
      expect(
        asciiIndex(saved, "INAM"),
        `${backend}: the INFO INAM must survive the save`,
      ).toBeGreaterThan(-1);
      const reopened = await taglib.open(saved.slice());
      try {
        expect(
          reopened.tag().title,
          `${backend}: title after the round-trip`,
        ).toStrictEqual("Kiss");
      } finally {
        reopened.dispose();
      }
    }
  });
});
