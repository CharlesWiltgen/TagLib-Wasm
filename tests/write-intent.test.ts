/**
 * Write-intent Task 7: the Embind boundary consumes an explicit DELTA — the
 * caller's changed keys — instead of rebuilding the merged property map and
 * writing it back through `setProperties`.
 *
 * Scenarios are physical, not projection-level: a title-only write must leave
 * the APEv2 and ID3v1 payloads byte-for-byte as the fixture built them, a
 * typed clear must touch every owning tag but nothing else, and a pending raw
 * ID3v2 frame must outrank a typed write to the same physical frame ID.
 *
 * Fixtures carry the same fields in ID3v2 and ID3v1 (with different values)
 * so MPEG's default save-time ID3v1 -> ID3v2 duplication fills nothing and
 * cannot be confused with a write-path fabrication. Tests that need an empty
 * ID3v2 field disable duplication explicitly through the ID3v1 save modes.
 */

import { beforeAll, describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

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

/** ID3v1.1 block; `comment` occupies the 28 bytes before the track byte. */
function id3v1Tag(fields: {
  title?: string;
  artist?: string;
  album?: string;
  comment?: string;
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

/**
 * Build an MP3 from the fixture's audio frames plus exactly the requested tag
 * blocks. The fixture itself carries only an ID3v2 tag; any trailing ID3v1 is
 * trimmed so a seed never inherits hidden payloads.
 */
async function mp3With(seed: Mp3Seed): Promise<Uint8Array> {
  const plain = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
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

// --- physical assertions ----------------------------------------------------

function textOf(body: Uint8Array): string {
  // First body byte is the text-encoding marker; values are UTF-8 and may be
  // NUL-terminated (single-value text frames) or NUL-separated.
  return dec.decode(body.subarray(1)).replace(/\0+$/, "");
}

function hasBytes(haystack: Uint8Array, needle: string): boolean {
  const bytes = enc.encode(needle);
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

/**
 * The fixture every physical scenario starts from: all seven basic fields in
 * ID3v2 and ID3v1 (deliberately different values), an APEv2 tag holding its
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

let taglib: TagLib;

beforeAll(async () => {
  taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
});

describe("[emscripten] write-intent deltas reach every owning tag only", () => {
  // Baseline at HEAD: TagUnion::setArtist already clears all three tags.
  // Kept as the regression guard for "clear one key, nothing else".
  it("a typed clear removes only that key's frames and preserves distinct payloads", async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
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
      expect(hasBytes(saved, "ApeHiddenComment"), "APE comment survives").toBe(
        true,
      );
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

  // RED at HEAD: the full-map rewrite only reaches ID3v2 + ID3v1, so the
  // APEv2 ARTIST survives a public clear.
  it('setProperty("artist", "") clears an APEv2 artist', async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
    try {
      file.setProperty("artist", "");
      expect(file.save()).toStrictEqual(true);
      const saved = file.getFileBuffer();

      expect(file.getId3v2Frames("TPE1")).toStrictEqual([]);
      expect(hasBytes(saved, "ARTIST"), "no APEv2 ARTIST item remains").toBe(
        false,
      );
      expect(hasBytes(saved, "ApeArtist")).toBe(false);
      expect(id3v1AtEnd(saved)?.artist).toStrictEqual("");
      expect(id3v1AtEnd(saved)?.comment).toStrictEqual("V1Comment");
    } finally {
      file.dispose();
    }
  });

  // RED at HEAD: writeComment() erased COMMENT from the merged map and wrote
  // ID3v2 + ID3v1 only; the APEv2-only comment was unreachable.
  it('setComment("") clears an APEv2-only comment', async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
    try {
      file.tag().setComment("");
      expect(file.save()).toStrictEqual(true);
      const saved = file.getFileBuffer();

      expect(hasBytes(saved, "ApeHiddenComment")).toBe(false);
      expect(hasBytes(saved, "COMMENT"), "no APEv2 COMMENT item remains").toBe(
        false,
      );
      expect(id3v1AtEnd(saved)?.comment).toStrictEqual("");
      expect(id3v1AtEnd(saved)?.title).toStrictEqual("V1Title");
    } finally {
      file.dispose();
    }
  });

  // RED at HEAD: the merged projection (APE ARTIST / ID3v1 artist) fed back
  // into MPEG::File::setProperties rewrote ID3v1 and fabricated ID3v2 frames.
  it("a title-only setProperties leaves the secondary tags untouched", async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
    try {
      file.setProperties({ title: ["NewTitle"] });
      expect(file.save()).toStrictEqual(true);
      const saved = file.getFileBuffer();

      expect(file.tag().title).toStrictEqual("NewTitle");
      expect(file.getId3v2Frames("TPE1")).toHaveLength(1);
      expect(textFrameValue(file.getId3v2Frames(), "TPE1")).toStrictEqual(
        "V2Artist",
      );
      expect(hasBytes(saved, "ApeArtist"), "APEv2 ARTIST untouched").toBe(true);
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

  // RED at HEAD on the ID3v1 half (the full-map rewrite materialized the
  // projected secondaries); the APE half is the primary-only rule. COMPILATION
  // projects to the native TCMP frame, so its literal APE item key would be
  // visible if the secondary tag received the write.
  it("a nonbasic write lands on the primary tag only", async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
    try {
      file.setProperties({ compilation: ["1"] });
      expect(file.save()).toStrictEqual(true);
      const saved = file.getFileBuffer();

      expect(file.properties().compilation).toStrictEqual(["1"]);
      expect(textFrameValue(file.getId3v2Frames(), "TCMP")).toStrictEqual("1");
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

  // Baseline at HEAD (both call shapes shared mergeProperties); pinned because
  // the delta path now routes them through one entry point.
  it("setProperty and setProperties produce identical results", async () => {
    const first = await taglib.open(await mp3With(fullSeed()));
    const second = await taglib.open(await mp3With(fullSeed()));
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

  // Baseline at HEAD: setProperties already distinguished [] from [""].
  it('[""] is an empty value while [] is a clear', async () => {
    const emptyValue = await taglib.open(await mp3With(fullSeed()));
    const clear = await taglib.open(await mp3With(fullSeed()));
    try {
      emptyValue.setProperties({ title: [""] });
      clear.setProperties({ title: [] });

      const valueFrames = emptyValue.getId3v2Frames("TIT2");
      expect(valueFrames).toHaveLength(1);
      expect(textOf(valueFrames[0].data)).toStrictEqual("");
      expect(clear.getId3v2Frames("TIT2")).toStrictEqual([]);
    } finally {
      emptyValue.dispose();
      clear.dispose();
    }
  });

  // RED at HEAD: setLyrics rebuilt the whole map, so the APE-only artist and
  // the ID3v1-only basic fields were materialized into a new ID3v2 tag.
  it("setLyrics fabricates no basic-field writes", async () => {
    const seed = fullSeed();
    const file = await taglib.open(
      await mp3With({ ape: seed.ape, id3v1: seed.id3v1 }),
    );
    try {
      file.setLyrics([{ text: "LYRIC" }]);
      expect(file.getId3v2Frames("TPE1"), "no TPE1 before save").toStrictEqual(
        [],
      );
      expect(file.getId3v2Frames("TIT2"), "no TIT2 before save").toStrictEqual(
        [],
      );

      // "keep" disables MPEG's ID3v1 -> ID3v2 fill so the assertion sees the
      // write path alone.
      expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
      expect(file.getId3v2Frames("TPE1")).toStrictEqual([]);
      expect(file.getId3v2Frames("TIT2")).toStrictEqual([]);
      expect(file.getLyrics().map((lyric) => lyric.text)).toStrictEqual([
        "LYRIC",
      ]);
      expect(id3v1AtEnd(file.getFileBuffer())?.artist).toStrictEqual(
        "V1Artist",
      );
    } finally {
      file.dispose();
    }
  });
});

describe("[emscripten] pending raw ID3v2 frames outrank typed writes", () => {
  const RAW_TITLE = new Uint8Array([3, 0x52, 0x41, 0x57]); // encoding + "RAW"

  // RED at HEAD: tw.setTitle removed the raw UnknownFrame and replaced TIT2.
  it("a raw replacement suppresses only the typed ID3v2 mutation", async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
    try {
      file.setId3v2Frames("TIT2", [RAW_TITLE]);
      file.tag().setTitle("TypedTitle");

      const tit2 = file.getId3v2Frames("TIT2");
      expect(tit2).toHaveLength(1);
      expect(tit2[0].data).toStrictEqual(RAW_TITLE);
      // The typed write still reaches the other owning tags: the read
      // projection falls back to APEv2's title.
      expect(file.properties().title).toStrictEqual(["TypedTitle"]);

      expect(file.save()).toStrictEqual(true);
      const reopened = await taglib.open(file.getFileBuffer());
      try {
        // The raw body survives the save. TagLib now parses it as a text TIT2
        // (the in-memory write stored an UnknownFrame), so its projection is
        // the raw payload, not the suppressed typed value.
        expect(reopened.getId3v2Frames("TIT2")[0]?.data).toStrictEqual(
          RAW_TITLE,
        );
        expect(id3v1AtEnd(reopened.getFileBuffer())?.title).toStrictEqual(
          "TypedTitle",
        );
      } finally {
        reopened.dispose();
      }
    } finally {
      file.dispose();
    }
  });

  // Baseline at HEAD: the imperative raw write applied after the typed one.
  it("a raw replacement after a typed write wins", async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
    try {
      file.tag().setTitle("TypedTitle");
      file.setId3v2Frames("TIT2", [RAW_TITLE]);
      expect(file.getId3v2Frames("TIT2")[0]?.data).toStrictEqual(RAW_TITLE);
    } finally {
      file.dispose();
    }
  });

  // RED at HEAD: the typed setter recreated the removed frame.
  it("a raw removal blocks recreation by a later typed write", async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
    try {
      file.removeId3v2Frames("TIT2");
      file.tag().setTitle("TypedTitle");

      expect(file.getId3v2Frames("TIT2")).toStrictEqual([]);
      expect(file.properties().title).toStrictEqual(["TypedTitle"]);
    } finally {
      file.dispose();
    }
  });

  // Baseline at HEAD: the imperative removal applied after the typed write.
  it("a raw removal after a typed write wins", async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
    try {
      file.tag().setTitle("TypedTitle");
      file.removeId3v2Frames("TIT2");
      expect(file.getId3v2Frames("TIT2")).toStrictEqual([]);
    } finally {
      file.dispose();
    }
  });

  // RED at HEAD before the first save (the typed write recreated TIT2); the
  // second half proves a successful save settles the pending raw state.
  it("a successful save settles the pending raw removal", async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
    try {
      file.removeId3v2Frames("TIT2");
      file.tag().setTitle("Suppressed");
      expect(file.getId3v2Frames("TIT2")).toStrictEqual([]);

      expect(file.save({ id3v1: "keep" })).toStrictEqual(true);

      // The raw removal is now on disk and no longer pending: a typed write
      // applies normally again.
      file.tag().setTitle("AfterSettle");
      const tit2 = file.getId3v2Frames("TIT2");
      expect(tit2).toHaveLength(1);
      expect(textFrameValue(tit2, "TIT2")).toStrictEqual("AfterSettle");
      expect(file.save({ id3v1: "keep" })).toStrictEqual(true);
      expect(file.tag().title).toStrictEqual("AfterSettle");
    } finally {
      file.dispose();
    }
  });
});

describe("[emscripten] int-pair delta normalization", () => {
  // Baseline at HEAD (the old full-map fold); guards the delta-time fold.
  it("folds a separate total into the number field exactly once", async () => {
    const file = await taglib.open(await mp3With(fullSeed()));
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

  // Baseline at HEAD: stageTrackWrite routes the pair through setProperty.
  it("setTrack preserves an existing stated total", async () => {
    const seed = fullSeed();
    const file = await taglib.open(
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
});
