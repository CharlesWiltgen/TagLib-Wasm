/**
 * @fileoverview tag() reads the tag union per tag; properties() reads the
 * owning tag (taglib-fs46, taglib-kabx).
 *
 * TagLib's tag union reports the FIRST non-empty tag's PropertyMap while its
 * scalar accessors fall back per field across the union, and the union has no
 * merged map. The scalar surface (`tag()`) therefore projects each field from
 * the tags' OWN maps: the first tag in union order whose map has a non-empty
 * value, and that entry's first value. The property map stays TagLib's own map
 * (first non-empty tag), and a write is a delta that never derives from either
 * read. taglib-fs46 (a read-back save erasing a secondary-only value) stays
 * fixed because the write path carries intent, not because the read merges.
 *
 * Matroska segment titles are container metadata, not a tag's property map,
 * and stay out of both surfaces.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { patchFlacComments } from "./test-utils.ts";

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
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** A RIFF INFO subchunk value, or "" when the chunk or entry is absent. */
function riffInfoValue(wav: Uint8Array, id: string): string {
  for (let o = 12; o + 8 <= wav.length;) {
    const chunkId = ascii(wav, o, 4);
    const size = u32le(wav, o + 4);
    if (chunkId === "LIST" && ascii(wav, o + 8, 4) === "INFO") {
      for (let p = o + 12; p + 8 <= o + 8 + size;) {
        const subId = ascii(wav, p, 4);
        const subSize = u32le(wav, p + 4);
        if (subId === id) {
          return latin1
            .decode(wav.subarray(p + 8, p + 8 + subSize))
            .replace(/\0+$/, "")
            .trim();
        }
        p += 8 + subSize + (subSize % 2);
      }
    }
    o += 8 + size + (size % 2);
  }
  return "";
}

/** ID3v1 artist field (bytes 33..62 of the trailing TAG block). */
const v1ArtistOf = (bytes: Uint8Array) =>
  latin1
    .decode(bytes.subarray(bytes.length - 95, bytes.length - 65))
    .replace(/\0/g, "")
    .trim();

type RiffChunk = { id: string; data: Uint8Array };

/**
 * Copy an ID3v2 tag with one frame removed, or replaced by a zero-length
 * frame. The latter is the present-but-empty projection an empty text frame
 * produces.
 */
function id3v2WithoutFrame(
  tag: Uint8Array,
  frameId: string,
  mode: "remove" | "empty",
): Uint8Array {
  if (ascii(tag, 0, 3) !== "ID3") throw new Error("fixture: no ID3v2 tag");
  const version = tag[3];
  const tagSize = synchsafe(tag, 6);
  const kept: Uint8Array[] = [];
  let found = false;
  for (let o = 10; o + 10 <= 10 + tagSize;) {
    const id = ascii(tag, o, 4);
    if (id === "\0\0\0\0") break;
    const size = version >= 4 ? synchsafe(tag, o + 4) : u32be(tag, o + 4);
    if (id === frameId) {
      found = true;
      if (mode === "empty") {
        // A zero-size frame is deleted by the parser, which would make this an
        // ABSENT frame. Size 1 keeps the frame with an empty text projection,
        // the case the projection rule must handle.
        const emptied = new Uint8Array(11);
        emptied.set(text.encode(frameId), 0);
        emptied.set([0, 0, 0, 1], 4);
        emptied[10] = 3;
        kept.push(emptied);
      }
    } else {
      kept.push(tag.slice(o, o + 10 + size));
    }
    o += 10 + size;
  }
  if (!found) throw new Error(`fixture: expected an ID3v2 ${frameId} frame`);

  const body = kept.reduce((n, f) => n + f.length, 0);
  const out = new Uint8Array(10 + body);
  out.set(tag.subarray(0, 10), 0);
  putSynchsafe(out, 6, body);
  let at = 10;
  for (const frame of kept) {
    out.set(frame, at);
    at += frame.length;
  }
  return out;
}

/**
 * The WAV fixture with its ID3v2 TIT2 frame removed or emptied, leaving the
 * RIFF INFO INAM as the file's only title. ID3v2 stays the union's first
 * non-empty tag (it carries other frames), so the title is visible only
 * through the per-tag scalar projection.
 */
function wavWithTitleFrame(
  wav: Uint8Array,
  mode: "remove" | "empty",
): Uint8Array {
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
  id3.data = id3v2WithoutFrame(id3.data, "TIT2", mode);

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

/**
 * The TrueAudio fixture with TPE1 removed from its leading ID3v2 tag and an
 * ID3v1 artist appended. ID3v2 stays the union's first non-empty tag, so the
 * artist is visible only through the per-tag scalar projection.
 */
function withId3v1Artist(tta: Uint8Array): Uint8Array {
  const tagSize = synchsafe(tta, 6);
  const tagEnd = 10 + tagSize;
  const newTag = id3v2WithoutFrame(tta.subarray(0, tagEnd), "TPE1", "remove");
  const out = new Uint8Array(newTag.length + (tta.length - tagEnd) + 128);
  out.set(newTag, 0);
  out.set(tta.subarray(tagEnd), newTag.length);
  const v1 = out.length - 128;
  out.set(text.encode("TAG"), v1);
  out.set(text.encode("Song"), v1 + 3);
  out.set(text.encode("V1 Artist"), v1 + 33);
  out[v1 + 127] = 255;
  return out;
}

/** One ID3v2.4 frame: synchsafe size, no flags. */
function id3v2Frame(id: string, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(10 + payload.length);
  frame.set(text.encode(id), 0);
  putSynchsafe(frame, 4, payload.length);
  frame.set(payload, 10);
  return frame;
}

/** A UTF-8 text frame; embedded NULs make it multi-valued (ID3v2.4). */
const id3v2TextFrame = (id: string, value: string) =>
  id3v2Frame(id, cat(new Uint8Array([3]), text.encode(value)));

function id3v2Tag(frames: Uint8Array[]): Uint8Array {
  const body = cat(...frames);
  const tag = new Uint8Array(10 + body.length);
  tag.set(text.encode("ID3"), 0);
  tag[3] = 4; // major version; the revision byte stays 0
  putSynchsafe(tag, 6, body.length);
  tag.set(body, 10);
  return tag;
}

/** One APEv2 text item: 4-byte value size, flags 0, key NUL, value. */
function apeTextItem(key: string, value: string): Uint8Array {
  const encoded = text.encode(value);
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, encoded.length, true);
  return cat(head, text.encode(key), new Uint8Array([0]), encoded);
}

/** Footer-only APEv2 tag, as most writers append it. */
function apev2Tag(items: Uint8Array[]): Uint8Array {
  const body = cat(...items);
  const footer = new Uint8Array(32);
  footer.set(text.encode("APETAGEX"), 0);
  const view = new DataView(footer.buffer);
  view.setUint32(8, 2000, true); // version
  view.setUint32(12, body.length + footer.length, true); // tag size
  view.setUint32(16, items.length, true); // item count
  return cat(body, footer);
}

/** A bare ID3v1 block (genre 255 = none). */
function id3v1Tag(fields: { title?: string; artist?: string }): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(text.encode("TAG"), 0);
  const put = (offset: number, width: number, value: string | undefined) => {
    if (value !== undefined) {
      tag.set(text.encode(value).subarray(0, width), offset);
    }
  };
  put(3, 30, fields.title);
  put(33, 30, fields.artist);
  tag[127] = 255;
  return tag;
}

interface Mp3Seed {
  readonly id3v2?: Uint8Array[] | undefined;
  readonly ape?: Uint8Array[] | undefined;
  readonly id3v1?: Parameters<typeof id3v1Tag>[0] | undefined;
}

/** The fixture's audio frames plus exactly the requested tag blocks. */
async function mp3With(seed: Mp3Seed): Promise<Uint8Array> {
  const plain = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const tagEnd = 10 + synchsafe(plain, 6);
  let audio: Uint8Array = plain.subarray(tagEnd);
  if (audio.length >= 128 && ascii(audio, audio.length - 128, 3) === "TAG") {
    audio = audio.subarray(0, audio.length - 128);
  }
  return cat(
    seed.id3v2 === undefined ? new Uint8Array(0) : id3v2Tag(seed.id3v2),
    audio,
    seed.ape === undefined ? new Uint8Array(0) : apev2Tag(seed.ape),
    seed.id3v1 === undefined ? new Uint8Array(0) : id3v1Tag(seed.id3v1),
  );
}

describe("the tag union's scalar surface", () => {
  // ID3v2 carries a multi-value title and no artist; APEv2 carries the artist
  // and a comment; ID3v1 carries values under both fields. The projection
  // takes, per field, the first tag in union order with a non-empty value and
  // that entry's FIRST value — never one pre-merged map.
  it("projects each field from that tag's own map, identically on both backends", async () => {
    const seed = await mp3With({
      id3v2: [id3v2TextFrame("TIT2", "T1\0T2")],
      ape: [
        apeTextItem("ARTIST", "Ape Artist"),
        apeTextItem("COMMENT", "Ape Comment"),
      ],
      id3v1: { title: "V1 Title", artist: "V1 Artist" },
    });
    const observed: Record<string, unknown>[] = [];
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      try {
        observed.push({
          title: file.tag().title,
          artist: file.tag().artist,
          comment: file.tag().comment,
          titleProperties: file.properties().title,
          artistProperties: file.properties().artist,
        });
        expect(
          file.tag().title,
          `${backend}: first value of the first tag`,
        ).toStrictEqual("T1");
        expect(
          file.tag().artist,
          `${backend}: first tag with an artist wins over ID3v1`,
        ).toStrictEqual("Ape Artist");
        // The old merged read map deliberately skipped COMMENT, so this value
        // was invisible to tag() on both backends.
        expect(
          file.tag().comment,
          `${backend}: comment owned by APEv2`,
        ).toStrictEqual("Ape Comment");
        // properties() is the owning tag's own map (TagLib semantics); the
        // projection above is a separate read and never feeds it. Neither the
        // APEv2 nor the ID3v1 artist is merged into MPEG's map.
        expect(
          file.properties().title,
          `${backend}: ID3v2's own multi-value list`,
        ).toStrictEqual(["T1", "T2"]);
        expect(
          file.properties().artist,
          `${backend}: no secondary tag's artist is merged into the map`,
        ).toBeUndefined();
      } finally {
        file.dispose();
      }
    }
    expect(observed[1], "the backends must agree").toStrictEqual(observed[0]);
  });

  // Defect: an unrelated edit flattened a FLAC's embedded ID3v2 title into the
  // Xiph block (TagLib's no-Xiph duplicate pass copies every union scalar).
  // With the Xiph block present there is no duplicate pass, and the delta never
  // carries the projection's value into a write.
  it("keeps an embedded ID3v2 title out of Xiph and reads it per-tag", async () => {
    const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const seed = cat(
      id3v2Tag([id3v2TextFrame("TIT2", "Id3 Title")]),
      patchFlacComments(flac, [], ["TITLE"]),
    );
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        expect(
          file.properties().title,
          `${backend}: the owning Xiph block has no title`,
        ).toBeUndefined();
        expect(
          file.tag().title,
          `${backend}: tag() projects the embedded ID3v2 title`,
        ).toStrictEqual("Id3 Title");
        file.setProperty("album", "New Album");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        asciiIndex(saved, "TITLE="),
        `${backend}: the embedded ID3 title is not flattened into Xiph`,
      ).toStrictEqual(-1);
      expect(
        asciiIndex(saved, "Id3 Title"),
        `${backend}: the embedded ID3 title survives`,
      ).toBeGreaterThan(-1);
      const reopened = await taglib.open(saved);
      try {
        expect(
          reopened.tag().title,
          `${backend}: the title after the unrelated edit`,
        ).toStrictEqual("Id3 Title");
      } finally {
        reopened.dispose();
      }
    }
  });

  it("reads an INFO-only title through the projection and keeps it through a read-back save", async () => {
    const wav = wavWithTitleFrame(
      new Uint8Array(await readFile(FIXTURE_PATH.wav)),
      "remove",
    );
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(wav.slice());
      expect(
        file.properties().title,
        `${backend}: the owning ID3v2 tag has no title`,
      ).toBeUndefined();
      expect(file.tag().title, `${backend}: tag()`).toStrictEqual("Kiss");
      file.tag().setTitle(file.tag().title ?? "");
      expect(file.save(), `${backend}: save`).toStrictEqual(true);
      const saved = file.getFileBuffer();
      file.dispose();
      expect(
        riffInfoValue(saved, "INAM"),
        `${backend}: the INFO INAM value must survive the save`,
      ).toStrictEqual("Kiss");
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

  // A present-but-empty projection is not a value: the projection must skip
  // it and take INFO's INAM, or a read-back save sends "" and erases it
  // (taglib-fs46 review, observation A).
  it("skips a present-but-empty ID3v2 title and reads INFO's", async () => {
    const wav = wavWithTitleFrame(
      new Uint8Array(await readFile(FIXTURE_PATH.wav)),
      "empty",
    );
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(wav.slice());
      // WAV has no frame API; inspect the seed's ID3v2 chunk. The frame must
      // still be present (size 1 = its encoding byte); a zero-size frame is
      // dropped by the parser and would make this an absent-frame case.
      const tit2 = asciiIndex(wav, "TIT2");
      expect(tit2, `${backend}: seeded TIT2`).toBeGreaterThan(-1);
      expect(synchsafe(wav, tit2 + 4), `${backend}: TIT2 size`).toBe(1);
      expect(
        file.properties().title,
        `${backend}: an all-empty value is absent from the map`,
      ).toBeUndefined();
      expect(file.tag().title, `${backend}: tag()`).toStrictEqual("Kiss");
      expect(file.save(), `${backend}: save`).toStrictEqual(true);
      const saved = file.getFileBuffer();
      file.dispose();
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

  // Editing an unrelated field must not resurrect a projection value into a
  // write: the write is a delta of the caller's intent alone.
  it("keeps an INFO-only title through a comment write on both backends", async () => {
    const wav = wavWithTitleFrame(
      new Uint8Array(await readFile(FIXTURE_PATH.wav)),
      "remove",
    );
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(wav.slice());
      file.tag().setComment("NOTES");
      expect(file.save(), `${backend}: save`).toStrictEqual(true);
      const saved = file.getFileBuffer();
      expect(
        riffInfoValue(saved, "INAM"),
        `${backend}: the INFO INAM must survive the comment write`,
      ).toStrictEqual("Kiss");
      file.dispose();
      const reopened = await taglib.open(saved.slice());
      try {
        expect(
          reopened.tag().title,
          `${backend}: title after the comment write`,
        ).toStrictEqual("Kiss");
      } finally {
        reopened.dispose();
      }
    }
  });

  // The union covers more than WAV/MPEG/FLAC: TrueAudio, WavPack, APE and MPC
  // also read through ID3v1/ID3v2.
  it("reads an ID3v1-only artist from a TrueAudio tag union", async () => {
    const tta = withId3v1Artist(
      new Uint8Array(await readFile(FIXTURE_PATH.tta)),
    );
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(tta.slice());
      expect(v1ArtistOf(tta), `${backend}: seeded ID3v1 artist`).toStrictEqual(
        "V1 Artist",
      );
      expect(
        file.properties().artist,
        `${backend}: the owning ID3v2 tag has no artist`,
      ).toBeUndefined();
      expect(file.tag().artist, `${backend}: tag()`).toStrictEqual("V1 Artist");
      expect(file.save(), `${backend}: save`).toStrictEqual(true);
      const saved = file.getFileBuffer();
      expect(
        v1ArtistOf(saved),
        `${backend}: ID3v1 artist after the save`,
      ).toStrictEqual("V1 Artist");
      file.dispose();
      const reopened = await taglib.open(saved.slice());
      try {
        expect(
          reopened.tag().artist,
          `${backend}: artist after the round-trip`,
        ).toStrictEqual("V1 Artist");
      } finally {
        reopened.dispose();
      }
    }
  });

  // taglib-fs46 in the new model: the APEv2-only artist is preserved because
  // the title write is a delta of the caller's intent, and tag() still reads
  // the artist from APEv2's own map.
  it("a title edit keeps an APEv2-only artist, and tag() still reads it", async () => {
    const seed = await mp3With({
      id3v2: [id3v2TextFrame("TIT2", "V2 Title")],
      ape: [
        apeTextItem("ARTIST", "Ape Artist"),
        apeTextItem("TITLE", "Ape Title"),
      ],
      id3v1: { title: "V1 Title", artist: "V1 Artist" },
    });
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        expect(
          file.tag().artist,
          `${backend}: the APEv2 artist before the edit`,
        ).toStrictEqual("Ape Artist");
        file.tag().setTitle("New Title");
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer().slice();
      } finally {
        file.dispose();
      }
      expect(
        asciiIndex(saved, "ARTIST\0Ape Artist"),
        `${backend}: the APEv2 artist item is untouched`,
      ).toBeGreaterThan(-1);
      expect(
        asciiIndex(saved, "New Title"),
        `${backend}: the title intent reached the file`,
      ).toBeGreaterThan(-1);
      const reopened = await taglib.open(saved);
      try {
        expect(
          reopened.properties().artist,
          `${backend}: the map never merges the secondary-tag artist`,
        ).toBeUndefined();
        expect(
          reopened.tag().artist,
          `${backend}: tag() still reads the APEv2 artist`,
        ).toStrictEqual("Ape Artist");
      } finally {
        reopened.dispose();
      }
    }
  });
});
