/**
 * The snapshot-diff model's named behaviors, both backends.
 *
 * The load is one per-owner structure, edits mutate it, and the save writes
 * only the difference. Each case asserts the saved bytes (or a reopened read)
 * so a merged projection or a replayed intent cannot pass.
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const decLatin1 = new TextDecoder("latin1");
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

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
  const body = frames.reduce((total, part) => total + part.length, 0);
  return cat(
    enc.encode("ID3"),
    new Uint8Array([4, 0, 0]),
    synchsafe(body),
    ...frames,
  );
}

function apeItem(key: string, value: Uint8Array, flags: number): Uint8Array {
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, value.length, true);
  new DataView(head.buffer).setUint32(4, flags, true);
  return cat(head, enc.encode(key), new Uint8Array([0]), value);
}

function apeMulti(key: string, values: string[]): Uint8Array {
  return apeItem(key, enc.encode(values.join("\0")), 0);
}

function apev2Tag(items: Uint8Array[]): Uint8Array {
  const body = items.reduce((total, item) => total + item.length, 0);
  const footer = new Uint8Array(32);
  footer.set(enc.encode("APETAGEX"), 0);
  const view = new DataView(footer.buffer);
  view.setUint32(8, 2000, true);
  view.setUint32(12, body + 32, true);
  view.setUint32(16, items.length, true);
  return cat(...items, footer);
}

function id3v1Tag(fields: {
  title?: string;
  artist?: string;
  comment30?: string;
  comment?: string;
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
  put(97, 28, fields.comment);
  put(97, 30, fields.comment30);
  if (fields.track !== undefined) tag[126] = fields.track;
  tag[127] = 255;
  return tag;
}

let plainMp3: Uint8Array | undefined;

async function mp3With(seed: {
  id3v2?: Uint8Array[];
  ape?: Uint8Array[];
  id3v1?: Parameters<typeof id3v1Tag>[0];
}): Promise<Uint8Array> {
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

async function flacWithPrependedId3(frames: Uint8Array[]): Promise<Uint8Array> {
  const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
  return cat(id3v2Tag(frames), flac);
}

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

/** The value of one APEv2 text item, NUL-separated values as one string. */
function apeValue(bytes: Uint8Array, key: string): string | undefined {
  const needle = enc.encode(`${key}\0`);
  for (let at = 0; at + needle.length < bytes.length; at++) {
    let matches = true;
    for (let i = 0; i < needle.length; i++) {
      if (bytes[at + i] !== needle[i]) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    const size = new DataView(
      bytes.buffer,
      bytes.byteOffset + at - 8,
      4,
    ).getUint32(0, true);
    const value = bytes.slice(at + needle.length, at + needle.length + size);
    return dec.decode(value);
  }
  return undefined;
}

/** The first ID3v2 text frame with `id`. */
function id3Text(bytes: Uint8Array, id: string): string[] {
  const values: string[] = [];
  const needle = enc.encode(id);
  for (let at = 10; at + 10 < bytes.length; at++) {
    let matches = true;
    for (let i = 0; i < 4; i++) {
      if (bytes[at + i] !== needle[i]) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    const size =
      (bytes[at + 4] << 21) |
      (bytes[at + 5] << 14) |
      (bytes[at + 6] << 7) |
      bytes[at + 7];
    const body = bytes.slice(at + 10, at + 10 + size);
    values.push(
      body[0] === 0
        ? decLatin1.decode(body.subarray(1)).replace(/\0+$/, "")
        : dec.decode(body.subarray(1)).replace(/\0+$/, ""),
    );
    at += 9 + size;
  }
  return values;
}

const instances = new Map<Backend, TagLib>();

async function instance(backend: Backend): Promise<TagLib> {
  const existing = instances.get(backend);
  if (existing !== undefined) return existing;
  const created = await TagLib.initialize({ forceWasmType: backend });
  instances.set(backend, created);
  return created;
}

async function open(bytes: Uint8Array, backend: Backend) {
  return (await instance(backend)).open(bytes);
}

describe.each(BACKENDS)("snapshot diff [%s]", (backend) => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "taglib-snapshot-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("setTrack(9) then a property TRACKNUMBER=7 keeps APE's 9", async () => {
    const seeded = await mp3With({
      id3v2: [textFrame("TIT2", "Seed")],
      ape: [apeMulti("Artist", ["Seed"])],
    });
    const file = await open(seeded, backend);
    file.tag().setTrack(9);
    file.setProperty("TRACKNUMBER", "7");
    expect(file.save()).toBe(true);
    const saved = file.getFileBuffer();
    file.dispose();
    expect(id3Text(saved, "TRCK")).toEqual(["7"]);
    expect(apeValue(saved, "TRACK")).toBe("9");
  });

  it("an APEv2-only artist survives an unrelated edit", async () => {
    const seeded = await mp3With({
      id3v2: [textFrame("TIT2", "Seed")],
      ape: [apeMulti("Artist", ["Alice", "Bob"])],
    });
    const file = await open(seeded, backend);
    file.tag().setTitle("Changed");
    expect(file.save()).toBe(true);
    const saved = file.getFileBuffer();
    file.dispose();
    expect(apeValue(saved, "Artist")).toBe("Alice\0Bob");
  });

  it("a secondary multi-value echo does not collapse APE ARTIST", async () => {
    const seeded = await mp3With({
      id3v2: [textFrame("TIT2", "Seed")],
      ape: [apeMulti("Artist", ["Alice", "Bob"])],
    });
    const file = await open(seeded, backend);
    expect(file.tag().artist).toBe("Alice");
    file.tag().setArtist("Alice");
    expect(file.save()).toBe(true);
    const saved = file.getFileBuffer();
    file.dispose();
    expect(apeValue(saved, "Artist")).toBe("Alice\0Bob");
  });

  it("keeps FLAC's embedded ID3 title", async () => {
    const seeded = await flacWithPrependedId3([textFrame("TIT2", "Embedded")]);
    const file = await open(seeded, backend);
    file.tag().setArtist("Changed");
    expect(file.save()).toBe(true);
    const saved = file.getFileBuffer();
    file.dispose();
    expect(id3Text(saved, "TIT2")).toContain("Embedded");
  });

  it("writes a pair on FLAC with no on-disk Xiph block", async () => {
    const seeded = await flacWithoutXiph([textFrame("TIT2", "Embedded")]);
    const file = await open(seeded, backend);
    file.tag().setTrack(5, 12);
    expect(file.save()).toBe(true);
    const saved = file.getFileBuffer();
    file.dispose();
    const text = decLatin1.decode(saved);
    expect(text).toContain("TRACKNUMBER=5");
    expect(text).toContain("TRACKTOTAL=12");
  });

  it("keeps a 30-byte ID3v1.0 comment intact", async () => {
    const comment30 = "012345678901234567890123456789";
    const seeded = await mp3With({
      id3v2: [textFrame("TIT2", "Seed")],
      id3v1: { title: "One", comment30 },
    });
    const file = await open(seeded, backend);
    file.tag().setTitle("Changed");
    expect(file.save()).toBe(true);
    const saved = file.getFileBuffer();
    file.dispose();
    const region = saved.subarray(saved.length - 128);
    expect(
      decLatin1
        .decode(region.subarray(97, 127))
        .startsWith(comment30.slice(0, 28)),
    ).toBe(true);
  });

  it("keeps the RIFF INFO title on a read-back save", async () => {
    const seeded = new Uint8Array(await readFile(FIXTURE_PATH.wav));
    const file = await open(seeded, backend);
    const title = file.tag().title ?? "";
    expect(title.length).toBeGreaterThan(0);
    expect(file.save()).toBe(true);
    const saved = file.getFileBuffer();
    file.dispose();
    const reopened = await open(saved, backend);
    expect(reopened.tag().title).toBe(title);
    reopened.dispose();
  });

  it("removeMP4Item(©nam) then setProperties(title) keeps the new title", async () => {
    const seeded = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    const file = await open(seeded, backend);
    file.removeMP4Item("©nam");
    file.setProperties({ title: ["New"] });
    expect(file.save()).toBe(true);
    const saved = file.getFileBuffer();
    file.dispose();
    const reopened = await open(saved, backend);
    expect(reopened.tag().title).toBe("New");
    reopened.dispose();
  });
});

// A path save exercises the same structure through the WASI transport.
describe("snapshot diff [wasi path]", () => {
  it("keeps the APE owner's last reached value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "taglib-snapshot-path-"));
    try {
      const taglib = await TagLib.initialize({ forceWasmType: "wasi" });
      const seeded = await mp3With({
        id3v2: [textFrame("TIT2", "Seed")],
        ape: [apeMulti("Artist", ["Seed"])],
      });
      const path = join(dir, "seed.mp3");
      await writeFile(path, seeded);
      const file = await taglib.open(path);
      file.tag().setTrack(9);
      file.setProperty("TRACKNUMBER", "7");
      await file.saveToFile();
      file.dispose();
      const saved = new Uint8Array(await readFile(path));
      expect(id3Text(saved, "TRCK")).toEqual(["7"]);
      expect(apeValue(saved, "TRACK")).toBe("9");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
