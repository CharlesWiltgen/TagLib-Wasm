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
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { replaceAudioFilePictureByType } from "../src/taglib/audio-file-surface.ts";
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
        // the case the fallback rule must handle.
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
 * RIFF INFO INAM as the file's only title. This is the shape TagLib's
 * accessors read through the tag union and a first-tag-only PropertyMap does
 * not.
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
 * ID3v1 artist appended. ID3v2 stays the union's first tag, so the artist is
 * only visible through the union fallback.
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

describe("secondary-tag reads", () => {
  it("reads an INFO-only title and keeps it through a read-back save on both backends (saved bytes and typed reads)", async () => {
    const wav = wavWithTitleFrame(
      new Uint8Array(await readFile(FIXTURE_PATH.wav)),
      "remove",
    );
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(wav.slice());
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

  it("reads an INFO-only title and keeps it through a read-back save on both backends (properties() projection)", async () => {
    const wav = wavWithTitleFrame(
      new Uint8Array(await readFile(FIXTURE_PATH.wav)),
      "remove",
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

  // A present-but-empty projection is not a value: TagLib's own accessors fall
  // back for it, so the map must too, or a read-back save sends "" and INFO's
  // INAM is erased (taglib-fs46 review, observation A).
  it("falls back when the ID3v2 title frame is present but empty (saved bytes and typed reads)", async () => {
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

  it("falls back when the ID3v2 title frame is present but empty (properties() projection)", async () => {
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
      expect(file.properties().title, `${backend}: properties()`).toStrictEqual(
        ["Kiss"],
      );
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

  // Emscripten's writeComment re-sends the whole map, so it needs the same
  // fallback merge as the read: without it a comment write on a file whose
  // title lives only in INFO clears INAM (taglib-fs46 review).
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

  // The tag union covers more than WAV/MPEG/FLAC: TrueAudio, WavPack, APE and
  // MPC also fall back to ID3v1/ID3v2, and their setProperties writes every
  // source tag, so the merge is safe there too (taglib-fs46 review).
  it("reads an ID3v1-only artist from a TrueAudio tag union (saved bytes and typed reads)", async () => {
    const tta = withId3v1Artist(
      new Uint8Array(await readFile(FIXTURE_PATH.tta)),
    );
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(tta.slice());
      expect(v1ArtistOf(tta), `${backend}: seeded ID3v1 artist`).toStrictEqual(
        "V1 Artist",
      );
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

  it("reads an ID3v1-only artist from a TrueAudio tag union (properties() projection)", async () => {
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
        `${backend}: properties()`,
      ).toStrictEqual(["V1 Artist"]);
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
});

/** A 128-byte ID3v1 block holding only \a title. */
function id3v1TitleBlock(title: string): Uint8Array {
  const block = new Uint8Array(128);
  block.set(text.encode("TAG"), 0);
  block.set(text.encode(title), 3);
  block[127] = 255;
  return block;
}

/** A v2.4 ID3v2 tag holding one UTF-8 TIT2 frame. */
function id3v2Title(title: string): Uint8Array {
  const body = new Uint8Array([3, ...text.encode(title)]);
  const tag = new Uint8Array(10 + 10 + body.length);
  tag.set(text.encode("ID3"), 0);
  tag[3] = 4;
  putSynchsafe(tag, 6, 10 + body.length);
  tag.set(text.encode("TIT2"), 10);
  putSynchsafe(tag, 14, body.length);
  tag.set(body, 20);
  return tag;
}

/** The WAV fixture with its `id3 ` chunk dropped, so RIFF INFO is its only tag. */
function infoOnlyWav(wav: Uint8Array): Uint8Array {
  const kept: Uint8Array[] = [wav.subarray(0, 12)];
  for (let o = 12; o + 8 <= wav.length;) {
    const size = u32le(wav, o + 4);
    const end = Math.min(wav.length, o + 8 + size + (size % 2));
    if (ascii(wav, o, 4) !== "id3 " && ascii(wav, o, 4) !== "ID3 ") {
      kept.push(wav.subarray(o, end));
    }
    o = end;
  }
  const out = new Uint8Array(kept.reduce((n, part) => n + part.length, 0));
  let o = 0;
  for (const part of kept) {
    out.set(part, o);
    o += part.length;
  }
  putU32le(out, 4, out.length - 8);
  return out;
}

const DATA = "lib/taglib/tests/data";
const cat2 = (a: Uint8Array, b: Uint8Array) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

// A write that creates the primary tag (APEv2, ID3v2, Xiph) used to copy the
// secondary tag's values into it, through the whole-map round trip. Since 2a
// the write names only its own keys, so properties() must fall back to the
// secondary tag for the rest. Saved bytes keep the value.
describe("secondary-only values after a write creates the primary tag", () => {
  const SHAPES = [
    {
      name: "APE with ID3v1 only",
      seed: async () =>
        cat2(
          new Uint8Array(await readFile(`${DATA}/mac-399.ape`)),
          id3v1TitleBlock("Kept"),
        ),
    },
    {
      name: "TrueAudio with ID3v1 only",
      seed: async () =>
        cat2(
          new Uint8Array(await readFile(`${DATA}/empty.tta`)),
          id3v1TitleBlock("Kept"),
        ),
    },
    {
      name: "FLAC with ID3v2 only",
      seed: async () =>
        cat2(
          id3v2Title("Kept"),
          new Uint8Array(await readFile(`${DATA}/no-tags.flac`)),
        ),
    },
    {
      name: "WAV with RIFF INFO only",
      seed: async () =>
        infoOnlyWav(new Uint8Array(await readFile(FIXTURE_PATH.wav))),
      title: "Kiss",
    },
  ];
  for (const shape of SHAPES) {
    it(`${shape.name}: a COMPOSER write keeps the secondary title in properties()`, async () => {
      const seed = await shape.seed();
      const title = shape.title ?? "Kept";
      for (const backend of BACKENDS) {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        const file = await taglib.open(seed.slice());
        try {
          expect(
            file.properties().title,
            `${backend}: seeded title`,
          ).toStrictEqual([title]);
          file.setProperties({ COMPOSER: ["C"] });
          expect(
            file.properties().title,
            `${backend}: the secondary title after the write`,
          ).toStrictEqual([title]);
        } finally {
          file.dispose();
        }
      }
    });
  }

  it("clearTags removes RIFF INFO's non-basic fields beside ID3v2", async () => {
    const wav = new Uint8Array(await readFile(FIXTURE_PATH.wav));
    expect(riffInfoValue(wav, "INAM"), "fixture carries INFO").not.toBe("");
    const taglib = await TagLib.initialize();
    const seeded = await taglib.open(wav.slice());
    let withInfo: Uint8Array;
    try {
      // A non-basic field only INFO holds: the write reaches INFO and ID3v2,
      // then ID3v2's copy is removed.
      seeded.setProperties({ COPYRIGHT: ["(c) Info"] });
      seeded.removeId3v2Frames("TCOP");
      expect(seeded.save()).toStrictEqual(true);
      withInfo = seeded.getFileBuffer();
    } finally {
      seeded.dispose();
    }
    expect(riffInfoValue(withInfo, "ICOP"), "seeded ICOP").toStrictEqual(
      "(c) Info",
    );
    const { clearTags } = await import("../src/simple/index.ts");
    const cleared = await clearTags(withInfo);
    expect(
      riffInfoValue(cleared, "ICOP"),
      "ICOP after clearTags",
    ).toStrictEqual("");
  });
});

/** An ID3v2.4 tag of `frames`, each an ID and its body. */
function id3v2Tag(frames: [string, Uint8Array][]): Uint8Array {
  const size = frames.reduce((n, [, body]) => n + 10 + body.length, 0);
  const tag = new Uint8Array(10 + size);
  tag.set(text.encode("ID3"), 0);
  tag[3] = 4;
  putSynchsafe(tag, 6, size);
  let o = 10;
  for (const [id, body] of frames) {
    tag.set(text.encode(id), o);
    putSynchsafe(tag, o + 4, body.length);
    tag.set(body, o + 10);
    o += 10 + body.length;
  }
  return tag;
}

const latin1Bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const PNG = "\x89PNG";
/** An APIC body: a PNG of picture `type` whose bytes end in `marker`. */
const apic = (type: number, marker: string) =>
  latin1Bytes(
    `\x00image/png\x00${String.fromCharCode(type)}\x00${PNG}${marker}`,
  );
/** A POPM body of `email`, a rating byte and a play count of one. */
const popm = (email: string, rating: number) =>
  latin1Bytes(`${email}\x00${String.fromCharCode(rating)}\x00\x00\x00\x01`);
const has = (bytes: Uint8Array, marker: string) =>
  asciiIndex(bytes, marker) >= 0;
const byteText = (data: Uint8Array) => String.fromCharCode(...data);
const shownPictures = (file: {
  getPictures(): { type: string; data: Uint8Array }[];
}) => file.getPictures().map((p) => [p.type, byteText(p.data)]);

const FLAC_ID3V2 = "pictures and ratings that only a FLAC's ID3v2 tag holds";
// taglib-mfmy.49.1 (Charles, 2026-12-19): shown like text, FLAC's own winning
// for a picture type both hold; edits and removals reach every tag that holds
// them; a tag that never held one does not gain one.
describe(FLAC_ID3V2, () => {
  const bare = () =>
    readFile(`${DATA}/no-tags.flac`).then((b) => new Uint8Array(b));
  const seed = async (frames: [string, Uint8Array][]) =>
    cat2(id3v2Tag(frames), await bare());
  const COVER: [string, Uint8Array] = ["APIC", apic(3, "ID3COVER")];
  const RATING: [string, Uint8Array] = ["POPM", popm("a@b", 196)];

  for (const backend of BACKENDS) {
    const open = async (bytes: Uint8Array) => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      return taglib.open(bytes.slice());
    };
    type Opened = Awaited<ReturnType<typeof open>>;
    const saved = async (bytes: Uint8Array, edit: (f: Opened) => void) => {
      const file = await open(bytes);
      try {
        edit(file);
        expect(file.save()).toBe(true);
        return new Uint8Array(file.getFileBuffer());
      } finally {
        file.dispose();
      }
    };
    const read = async <T>(bytes: Uint8Array, get: (f: Opened) => T) => {
      const file = await open(bytes);
      try {
        return get(file);
      } finally {
        file.dispose();
      }
    };

    it(`[${backend}] are shown`, async () => {
      const source = await seed([COVER, RATING]);
      expect(await read(source, shownPictures)).toStrictEqual([
        ["FrontCover", `${PNG}ID3COVER`],
      ]);
      expect(await read(source, (f) => f.getRatings())).toStrictEqual([
        { rating: 196 / 255, email: "a@b", counter: 1 },
      ]);
    });

    it(`[${backend}] leave the file with removePictures() and setRatings([])`, async () => {
      const source = await seed([COVER, RATING]);
      const removed = await saved(source, (f) => {
        f.removePictures();
        f.setRatings([]);
      });
      expect([has(removed, "ID3COVER"), has(removed, "POPM")]).toStrictEqual([
        false,
        false,
      ]);
    });

    it(`[${backend}] leave the file with clearTags()`, async () => {
      const { clearTags } = await import("../src/simple/index.ts");
      const cleared = await clearTags(await seed([COVER, RATING]));
      expect([has(cleared, "ID3COVER"), has(cleared, "POPM")]).toStrictEqual([
        false,
        false,
      ]);
    });

    it(`[${backend}] take an edit, in FLAC's own and in the ID3v2 tag`, async () => {
      const source = await seed([COVER, RATING]);
      const edited = await saved(source, (f) => {
        replaceAudioFilePictureByType(f, {
          type: "FrontCover",
          mimeType: "image/png",
          data: latin1Bytes(`${PNG}NEWCOVER`),
        });
        f.setRating(0.4);
      });
      expect(has(edited, "ID3COVER")).toBe(false);
      const id3v2 = await read(edited, (f) => [
        f.getId3v2Frames("APIC").map(({ data }) => has(data, "NEWCOVER")),
        f.getId3v2Frames("POPM").map(({ data }) => data.at(1)),
      ]);
      // POPM: an empty email, then the rating byte, 0.4 * 255.
      expect(id3v2).toStrictEqual([[true], [102]]);
      const stripped = await saved(edited, (f) => f.stripId3Tags({ v2: true }));
      expect(await read(stripped, shownPictures)).toStrictEqual([
        ["FrontCover", `${PNG}NEWCOVER`],
      ]);
      expect(await read(stripped, (f) => f.getRating())).toBe(0.4);
    });

    it(`[${backend}] do not spread to a tag that held none`, async () => {
      const source = await seed([COVER]);
      const edited = await saved(source, (f) => {
        f.addPicture({
          type: "BackCover",
          mimeType: "image/png",
          data: latin1Bytes(`${PNG}NEWBACK`),
        });
        f.setRating(0.6);
      });
      expect(await read(edited, shownPictures)).toStrictEqual([
        ["BackCover", `${PNG}NEWBACK`],
        ["FrontCover", `${PNG}ID3COVER`],
      ]);
      expect(
        await read(edited, (f) => [
          f.getId3v2Frames("APIC").length,
          f.getId3v2Frames("POPM").length,
          f.getRating(),
        ]),
      ).toStrictEqual([1, 0, 0.6]);
    });

    it(`[${backend}] yield to FLAC's own picture of the same type`, async () => {
      const own = await saved(await bare(), (f) =>
        f.addPicture({
          type: "FrontCover",
          mimeType: "image/png",
          data: latin1Bytes(`${PNG}OWNCOVER`),
        }),
      );
      const source = cat2(id3v2Tag([COVER, ["APIC", apic(4, "ID3BACK")]]), own);
      expect(await read(source, shownPictures)).toStrictEqual([
        ["FrontCover", `${PNG}OWNCOVER`],
        ["BackCover", `${PNG}ID3BACK`],
      ]);
    });

    it(`[${backend}] written back as shown are no edit`, async () => {
      const source = await seed([COVER, RATING]);
      const counted = await read(source, (f) => {
        f.setPictures(f.getPictures());
        f.setRatings(f.getRatings());
        const { handle } = f as unknown as { handle: { isEdited(): boolean } };
        return handle.isEdited();
      });
      expect(counted).toBe(false);
    });

    // taglib-mfmy.80: FLAC's own pictures are shown first, so this order cannot
    // be stored; the C++ finds nothing to write, and the call is no edit.
    it(`[${backend}] in a new order across tags are no edit`, async () => {
      const own = await saved(await bare(), (f) =>
        f.addPicture({
          type: "FrontCover",
          mimeType: "image/png",
          data: latin1Bytes(`${PNG}OWNCOVER`),
        }),
      );
      const source = cat2(id3v2Tag([["APIC", apic(4, "ID3BACK")]]), own);
      const counted = await read(source, (f) => {
        f.setPictures([...f.getPictures()].reverse());
        const { handle } = f as unknown as { handle: { isEdited(): boolean } };
        return handle.isEdited();
      });
      expect(counted).toBe(false);
    });

    it(`[${backend}] survive stripId3Tags() in FLAC's own`, async () => {
      const stripped = await saved(await seed([COVER, RATING]), (f) =>
        f.stripId3Tags({ v2: true }),
      );
      expect(await read(stripped, (f) => f.getId3v2Frames())).toStrictEqual([]);
      expect(await read(stripped, shownPictures)).toStrictEqual([
        ["FrontCover", `${PNG}ID3COVER`],
      ]);
      // The Vorbis comment holds the number, not the email or the play count.
      expect(await read(stripped, (f) => f.getRating())).toBeCloseTo(
        196 / 255,
        5,
      );
    });

    // taglib-mfmy.49.1 review: with two ID3v2 tags, a rating is written as an
    // MP3's are: one rater's POPM is the field, so the second tag, which holds
    // another rater's, gains no copy of the first's.
    it(`[${backend}] a rating in two ID3v2 tags is written as an MP3's`, async () => {
      const source = cat2(
        cat2(
          id3v2Tag([["POPM", popm("a@x", 64)]]),
          id3v2Tag([["POPM", popm("b@x", 128)]]),
        ),
        await bare(),
      );
      const edited = await saved(source, (f) =>
        f.setRatings([{ rating: 0.4, email: "a@x" }]),
      );
      const count = (marker: string) =>
        byteText(edited).split(marker).length - 1;
      expect([count("a@x\0"), count("b@x\0")]).toStrictEqual([1, 0]);
    });

    it(`[${backend}] a picture in the Vorbis comment is shown and removed`, async () => {
      const be = (n: number) => [
        n >>> 24,
        (n >>> 16) & 255,
        (n >>> 8) & 255,
        n & 255,
      ];
      const field = (s: string) => [...be(s.length), ...latin1Bytes(s)];
      const block = Uint8Array.from([
        ...be(3),
        ...field("image/png"),
        ...field(""),
        ...be(0),
        ...be(0),
        ...be(0),
        ...be(0),
        ...field(`${PNG}XIPHCOVER`),
      ]);
      const source = await saved(await bare(), (f) =>
        f.setProperty(
          "METADATA_BLOCK_PICTURE",
          Buffer.from(block).toString("base64"),
        ),
      );
      expect(await read(source, shownPictures)).toStrictEqual([
        ["FrontCover", `${PNG}XIPHCOVER`],
      ]);
      const removed = await saved(source, (f) => f.removePictures());
      expect(await read(removed, (f) => f.getPictures())).toStrictEqual([]);
      expect(
        has(removed, Buffer.from(block).toString("base64").slice(0, 16)),
      ).toBe(false);
    });
  }
});

// taglib-mfmy.77: a rating in an ID3v2 tag is one in every format that has one.
describe("a rating in a format whose tag is ID3v2", () => {
  const FILES = [
    FIXTURE_PATH.wav,
    `${DATA}/empty.aiff`,
    `${DATA}/empty.tta`,
    `${DATA}/empty10ms.dsf`,
    `${DATA}/empty10ms.dff`,
  ];
  for (const backend of BACKENDS) {
    for (const path of FILES) {
      it(`[${backend}] ${path.split("/").at(-1)}: is stored, shown and removed`, async () => {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        const step = async (
          bytes: Uint8Array,
          edit: (f: AudioFile) => void,
        ) => {
          const file = await taglib.open(bytes.slice());
          try {
            edit(file);
            expect(file.save()).toBe(true);
            return new Uint8Array(file.getFileBuffer());
          } finally {
            file.dispose();
          }
        };
        const source = new Uint8Array(await readFile(path));
        const rated = await step(source, (f) => f.setRating(0.8));
        const file = await taglib.open(rated.slice());
        const shown = [file.getRating(), file.getId3v2Frames("POPM").length];
        file.dispose();
        expect(shown).toStrictEqual([0.8, 1]);
        const removed = await step(rated, (f) => f.setRatings([]));
        expect(has(removed, "POPM")).toBe(false);
      });
    }
  }
});
