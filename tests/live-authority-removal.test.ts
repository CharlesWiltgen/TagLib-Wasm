/**
 * Authority-removal regressions:
 *
 * 1. Explicit COMMENT deltas are not rewritten by the retired snapshot-era
 *    described-COMM echo guard.
 * 2. The shared native save policy keeps non-MPEG ID3v1 blocks and refuses to
 *    restore over audio after a FLAC strip.
 * 3. Track/disc totals belong to the owner that stores the pair (or are
 *    reconciled against an existing slash-form number on separate fields),
 *    never synthesized onto secondary owners.
 * 4. APE-family scalar track/year keep per-field tag-union precedence beside
 *    the APEv2 alias handling.
 */

import { afterAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { readTags } from "../src/simple/tag-operations.ts";
import {
  createTempFile,
  cleanupTempFiles,
  patchFlacComments,
} from "./test-utils.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const enc = new TextEncoder();
const decLatin1 = new TextDecoder("latin1");
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

afterAll(cleanupTempFiles);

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

function fieldsFrame(id: string, fields: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([3])];
  fields.forEach((field, index) => {
    if (index > 0) parts.push(new Uint8Array([0]));
    parts.push(enc.encode(field));
  });
  return frame(id, cat(...parts));
}

function textFrame(id: string, value: string): Uint8Array {
  return fieldsFrame(id, [value]);
}

function commentFrame(description: string, text: string): Uint8Array {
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

function id3v2Tag(frames: Uint8Array[]): Uint8Array {
  const body = cat(...frames);
  return cat(
    enc.encode("ID3"),
    new Uint8Array([4, 0, 0]),
    synchsafe(body.length),
    body,
  );
}

function apeItem(key: string, value: string): Uint8Array {
  const bytes = enc.encode(value);
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, bytes.length, true);
  return cat(head, enc.encode(key), new Uint8Array([0]), bytes);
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
  comment30?: string;
  genre?: number;
  track?: number;
}

function id3v1Tag(fields: Id3v1Fields): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set(enc.encode("TAG"), 0);
  const put = (offset: number, width: number, value: string | undefined) => {
    if (value !== undefined) {
      tag.set(enc.encode(value).subarray(0, width), offset);
    }
  };
  put(3, 30, fields.title);
  put(33, 30, fields.artist);
  put(63, 30, fields.album);
  put(93, 4, fields.year);
  if (fields.comment30 !== undefined) {
    put(97, 30, fields.comment30);
  } else {
    put(97, 28, fields.comment);
    if (fields.track !== undefined) {
      tag[125] = 0;
      tag[126] = fields.track;
    }
  }
  tag[127] = fields.genre ?? 255;
  return tag;
}

function id3v1AtEnd(bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length < 128) return undefined;
  const tag = bytes.subarray(bytes.length - 128);
  return decLatin1.decode(tag.subarray(0, 3)) === "TAG" ? tag : undefined;
}

function id3v1Track(bytes: Uint8Array): number {
  const block = id3v1AtEnd(bytes);
  if (block === undefined) throw new Error("no trailing ID3v1 block");
  return block[126];
}

async function mp3With(seed: {
  id3v2?: Uint8Array[];
  id3v1?: Uint8Array;
}): Promise<Uint8Array> {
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
    seed.id3v1 === undefined ? new Uint8Array(0) : seed.id3v1,
  );
}

function frameTexts(frames: { data: Uint8Array }[]): string[] {
  const decoder = new TextDecoder();
  return frames.map((entry) => {
    const text = decoder.decode(entry.data);
    return text.startsWith("\u0003") ? text.slice(1) : text;
  });
}

// --- 1. explicit COMMENT delta survives described COMM ----------------------

describe("explicit COMMENT deltas beside described COMM frames", () => {
  it("MPEG: setComment creates the bare frame and save({id3v1:'remove'}) keeps it", async () => {
    const described = "00000200 00000200";
    const seed = await mp3With({
      id3v2: [textFrame("TIT2", "Song"), commentFrame("iTunNORM", described)],
      id3v1: id3v1Tag({ title: "Song", comment: "V1C", genre: 17 }),
    });
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.tag().setComment("V1C");
        expect(file.save({ id3v1: "remove" })).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(id3v1AtEnd(saved), `${backend}: ID3v1 stripped`).toBeUndefined();
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getProperty("COMMENT"),
          `${backend}: requested bare COMM`,
        ).toStrictEqual(["V1C"]);
        expect(
          reopened.getProperty("COMMENT:ITUNNORM"),
          `${backend}: described COMM survives`,
        ).toStrictEqual([described]);
      } finally {
        reopened.dispose();
      }
    }
  });
});

// --- 2. shared native save policy -------------------------------------------

describe("shared native save policy", () => {
  it("FLAC: stripId3Tags({v1:true}) never restores over a payload that looks like TAG", async () => {
    const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const payload = new Uint8Array(128);
    payload.set(enc.encode("TAG"), 0);
    for (let i = 3; i < payload.length; i++) payload[i] = (i * 7) % 256;
    const seed = cat(
      flac,
      payload,
      id3v1Tag({
        title: "V1Title",
        comment30: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123",
        genre: 17,
      }),
    );
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.stripId3Tags({ v1: true });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        saved.subarray(saved.length - 128),
        `${backend}: the payload block must not be overwritten`,
      ).toStrictEqual(payload);
    }
  });

  it("APE: save({id3v1:'remove'}) is ignored and keeps the v1.0 block byte-identical", async () => {
    const base = new Uint8Array(
      await readFile("lib/taglib/tests/data/mac-399.ape"),
    );
    const block = id3v1Tag({
      title: "V1Title",
      comment30: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123",
      genre: 17,
    });
    const seed = cat(base, apev2Tag([apeItem("COMPOSER", "Old")]), block);
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        expect(file.save({ id3v1: "remove" })).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        saved.subarray(saved.length - 128),
        `${backend}: non-MPEG ignores save options`,
      ).toStrictEqual(block);
    }
  });
});

// --- 3. pair/total ownership -------------------------------------------------

describe("pair/total ownership at the storage owner", () => {
  it("MPEG: TRACKTOTAL-only updates TRCK and leaves ID3v1's track byte alone", async () => {
    const seed = await mp3With({
      id3v2: [textFrame("TRCK", "3/10"), textFrame("TIT2", "Song")],
      id3v1: id3v1Tag({ title: "Song", track: 7, genre: 17 }),
    });
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ TRACKTOTAL: ["12"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        id3v1Track(saved),
        `${backend}: untouched ID3v1 track byte`,
      ).toStrictEqual(7);
      const reopened = await tl.open(saved);
      try {
        expect(reopened.properties().trackNumber).toStrictEqual(["3/12"]);
        expect(reopened.getProperty("TRACKTOTAL")).toBeUndefined();
        expect(reopened.tag().track).toStrictEqual(3);
        expect(
          frameTexts(reopened.getId3v2Frames("TRCK")),
          `${backend}: raw TRCK frame`,
        ).toStrictEqual(["3/12"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it("MPEG: TRACKTOTAL folds into TRCK and removes a stale TXXX:TRACKTOTAL", async () => {
    const seed = await mp3With({
      id3v2: [
        textFrame("TRCK", "3/10"),
        fieldsFrame("TXXX", ["TRACKTOTAL", "10"]),
        textFrame("TIT2", "Song"),
      ],
    });
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ TRACKTOTAL: ["12"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getProperty("TRACKTOTAL"),
          `${backend}: stale TXXX:TRACKTOTAL removed`,
        ).toBeUndefined();
        expect(reopened.properties().trackNumber).toStrictEqual(["3/12"]);
        expect(
          frameTexts(reopened.getId3v2Frames("TXXX")),
          `${backend}: no TXXX survives`,
        ).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
      const tmp = await createTempFile(".mp3");
      try {
        await writeFile(tmp, saved);
        const tags = await readTags(tmp);
        expect(tags.totalTracks, `${backend}: readTags total`).toStrictEqual(
          12,
        );
        expect(tags.track).toStrictEqual(3);
        expect(tags.trackNumber).toStrictEqual("3/12");
      } finally {
        await rm(tmp).catch(() => {});
      }
    }
  });

  it("FLAC: a total update takes the old total out of the number and stays separate", async () => {
    const tlSeed = await TagLib.initialize({ forceWasmType: "emscripten" });
    const seedFile = await tlSeed.open(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
    );
    let seed: Uint8Array;
    try {
      seedFile.setProperties({
        TRACKNUMBER: ["3/12"],
        DISCNUMBER: ["2/5"],
      });
      expect(seedFile.save()).toStrictEqual(true);
      seed = seedFile.getFileBuffer();
    } finally {
      seedFile.dispose();
    }
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ TRACKTOTAL: ["11"], DISCTOTAL: ["6"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.properties().trackNumber,
          `${backend}: track without the old total`,
        ).toStrictEqual(["3"]);
        expect(reopened.properties().totalTracks).toStrictEqual(["11"]);
        expect(
          reopened.properties().discNumber,
          `${backend}: disc without the old total`,
        ).toStrictEqual(["2"]);
        expect(reopened.properties().totalDiscs).toStrictEqual(["6"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  // The freeform TRACKNUMBER twin is a copy of the track number (ADR-010 as
  // amended 2026-12-16), so a total pairs with it, as it pairs with an
  // ID3v1-only track. Pairing with 0 instead also removed the twin, and with
  // it the only copy of the number.
  it("MP4: a total-only write over a freeform TRACKNUMBER twin keeps the number", async () => {
    const tlSeed = await TagLib.initialize({ forceWasmType: "emscripten" });
    const seedFile = await tlSeed.open(
      new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
    );
    let seed: Uint8Array;
    try {
      seedFile.removeMP4Item("trkn");
      seedFile.setMP4Item("----:com.apple.iTunes:TRACKNUMBER", "7");
      expect(seedFile.save()).toStrictEqual(true);
      seed = seedFile.getFileBuffer();
    } finally {
      seedFile.dispose();
    }
    {
      const check = await tlSeed.open(seed.slice());
      try {
        expect(check.getMP4Item("trkn") || "").toStrictEqual("");
        expect(
          check.getMP4Item("----:com.apple.iTunes:TRACKNUMBER"),
        ).toStrictEqual("7");
      } finally {
        check.dispose();
      }
    }
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ TRACKTOTAL: ["12"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.getMP4Item("trkn"),
          `${backend}: the twin's number pairs with the total`,
        ).toStrictEqual("7/12");
        expect(
          reopened.getMP4Item("----:com.apple.iTunes:TRACKNUMBER") || "",
          `${backend}: the twin is folded into trkn`,
        ).toStrictEqual("");
      } finally {
        reopened.dispose();
      }
    }
  });

  // TOTALTRACKS/TOTALDISCS are alias spellings of TRACKTOTAL/DISCTOTAL
  // (src/constants/properties.ts READ_ALIASES). A total the pair owner
  // replaces or folds must be found, and removed, under either spelling, or
  // the stale one wins the next read (taglib-mfmy.26).
  it("FLAC: a stated pair replaces a TOTALTRACKS/TOTALDISCS alias total", async () => {
    const seed = patchFlacComments(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      [
        ["TRACKNUMBER", "3"],
        ["TOTALTRACKS", "12"],
        ["DISCNUMBER", "1"],
        ["TOTALDISCS", "2"],
      ],
      ["TRACKNUMBER", "TRACKTOTAL", "DISCNUMBER", "DISCTOTAL"],
    );
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const [label, edit] of [
        [
          "setProperties",
          (f: Awaited<ReturnType<typeof tl.open>>) =>
            f.setProperties({ trackNumber: ["5/20"], discNumber: ["2/3"] }),
        ],
        [
          "tag().setTrack",
          (f: Awaited<ReturnType<typeof tl.open>>) => {
            f.tag().setTrack(5, 20);
            f.setProperties({ discNumber: ["2/3"] });
          },
        ],
      ] as const) {
        const file = await tl.open(seed.slice());
        let saved: Uint8Array;
        try {
          edit(file);
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          const props = reopened.properties() as Record<string, string[]>;
          expect(
            {
              trackNumber: props.trackNumber,
              totalTracks: props.totalTracks,
              TOTALTRACKS: reopened.getProperty("TOTALTRACKS"),
              discNumber: props.discNumber,
              totalDiscs: props.totalDiscs,
              TOTALDISCS: reopened.getProperty("TOTALDISCS"),
            },
            `${backend} ${label}: the alias total survived the stated pair`,
          ).toStrictEqual({
            trackNumber: ["5/20"],
            totalTracks: undefined,
            TOTALTRACKS: undefined,
            discNumber: ["2/3"],
            totalDiscs: undefined,
            TOTALDISCS: undefined,
          });
        } finally {
          reopened.dispose();
        }
      }
    }
  });

  it("MPEG: a bare number folds a TXXX:TOTALTRACKS alias total into TRCK", async () => {
    const seed = await mp3With({
      id3v2: [
        textFrame("TRCK", "3"),
        fieldsFrame("TXXX", ["TOTALTRACKS", "12"]),
        textFrame("TIT2", "Song"),
      ],
    });
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ trackNumber: ["5"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          {
            TRCK: frameTexts(reopened.getId3v2Frames("TRCK")),
            TXXX: frameTexts(reopened.getId3v2Frames("TXXX")),
          },
          `${backend}: the alias total was not folded`,
        ).toStrictEqual({ TRCK: ["5/12"], TXXX: [] });
      } finally {
        reopened.dispose();
      }
    }
  });

  /** A FLAC with the given Vorbis fields and a prepended ID3v2 tag. */
  async function flacWithId3v2(
    fields: Array<[string, string]>,
    frames: Uint8Array[],
  ): Promise<Uint8Array> {
    const flac = patchFlacComments(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      fields,
      ["TRACKNUMBER", "TRACKTOTAL", "DISCNUMBER", "DISCTOTAL"],
    );
    return cat(id3v2Tag(frames), flac);
  }

  async function savedAfter(
    backend: (typeof BACKENDS)[number],
    seed: Uint8Array,
    edit: (file: Awaited<ReturnType<TagLib["open"]>>) => void,
  ): Promise<Awaited<ReturnType<TagLib["open"]>>> {
    const tl = await TagLib.initialize({ forceWasmType: backend });
    const file = await tl.open(seed.slice());
    let saved: Uint8Array;
    try {
      edit(file);
      expect(file.save(), `${backend}: save`).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    return tl.open(saved);
  }

  // A stated pair carries its total into every tag holding the field: a
  // FLAC file's ID3v2 with only TXXX:TRACKTOTAL takes the pair's total
  // rather than keeping an old one that the read then reports.
  it("FLAC: a stated pair updates an ID3v2 TXXX:TRACKTOTAL that holds no number", async () => {
    const seed = await flacWithId3v2(
      [
        ["TRACKNUMBER", "3"],
        ["TRACKTOTAL", "12"],
      ],
      [fieldsFrame("TXXX", ["TRACKTOTAL", "12"])],
    );
    for (const backend of BACKENDS) {
      const reopened = await savedAfter(backend, seed, (f) =>
        f.tag().setTrack(3, 15),
      );
      try {
        const props = reopened.properties() as Record<string, string[]>;
        expect(
          {
            trackNumber: props.trackNumber,
            totalTracks: props.totalTracks,
            TXXX: frameTexts(reopened.getId3v2Frames("TXXX")),
          },
          `${backend}: a stale ID3v2 total survived`,
        ).toStrictEqual({
          trackNumber: ["3/15"],
          totalTracks: ["15"],
          TXXX: ["TRACKTOTAL\u000015"],
        });
      } finally {
        reopened.dispose();
      }
    }
  });

  // The pair-or-total winner is decided once, against the file's read, so
  // every tag takes the same answer (owner, 2026-12-16: "the file").
  it("FLAC: a pair changed beside an echoed total reaches every tag the same", async () => {
    const seed = await flacWithId3v2(
      [["TRACKNUMBER", "3/12"]],
      [textFrame("TRCK", "3/10")],
    );
    for (const backend of BACKENDS) {
      const reopened = await savedAfter(backend, seed, (f) =>
        f.setProperties({ trackNumber: ["3/15"], totalTracks: ["12"] }),
      );
      try {
        expect(
          {
            trackNumber: reopened.properties().trackNumber,
            TRCK: frameTexts(reopened.getId3v2Frames("TRCK")),
          },
          `${backend}: the tags disagree`,
        ).toStrictEqual({ trackNumber: ["3/15"], TRCK: ["3/15"] });
      } finally {
        reopened.dispose();
      }
    }
  });

  // A file that already contradicts itself (TRCK 3/12 beside a
  // TXXX:TRACKTOTAL of 10) read and written back unchanged stays as it is:
  // each value matches one of the file's spellings, so it is an echo.
  it("MPEG: an unchanged write-back of a self-contradicting pair changes nothing", async () => {
    const seed = await mp3With({
      id3v2: [
        textFrame("TRCK", "3/12"),
        fieldsFrame("TXXX", ["TRACKTOTAL", "10"]),
        textFrame("TIT2", "Song"),
      ],
    });
    for (const backend of BACKENDS) {
      const reopened = await savedAfter(backend, seed, (f) =>
        f.setProperties({ trackNumber: ["3/12"], totalTracks: ["10"] }),
      );
      try {
        expect(
          {
            TRCK: frameTexts(reopened.getId3v2Frames("TRCK")),
            TXXX: frameTexts(reopened.getId3v2Frames("TXXX")),
          },
          `${backend}: an echo rewrote the pair`,
        ).toStrictEqual({ TRCK: ["3/12"], TXXX: ["TRACKTOTAL\u000010"] });
      } finally {
        reopened.dispose();
      }
    }
  });

  // An echo of a separate total that states none ("0") is the file's own
  // value, not a change: writing the read back keeps the pair's total.
  it("FLAC: writing back a pair beside a zero TRACKTOTAL keeps the pair", async () => {
    const seed = patchFlacComments(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      [
        ["TRACKNUMBER", "3/12"],
        ["TRACKTOTAL", "0"],
      ],
      ["TRACKNUMBER", "TRACKTOTAL"],
    );
    for (const backend of BACKENDS) {
      const reopened = await savedAfter(backend, seed, (f) =>
        f.setProperties({
          ...(f.properties() as Record<string, string[]>),
          title: ["Edited"],
        }),
      );
      try {
        expect(
          reopened.properties().trackNumber,
          `${backend}: the echoed zero total dropped the pair's total`,
        ).toStrictEqual(["3/12"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  // A pair whose total is zero ("3/0") states no total, like a separate "0":
  // writing the read back beside a separate total of 12 keeps the 12.
  it('writing back a "3/0" pair beside a separate total keeps the total, on MP3 and FLAC', async () => {
    const mp3 = await mp3With({
      id3v2: [
        textFrame("TRCK", "3/0"),
        fieldsFrame("TXXX", ["TRACKTOTAL", "12"]),
        textFrame("TIT2", "Song"),
      ],
    });
    const flac = patchFlacComments(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      [
        ["TRACKNUMBER", "3/0"],
        ["TRACKTOTAL", "12"],
      ],
      ["TRACKNUMBER", "TRACKTOTAL"],
    );
    for (const backend of BACKENDS) {
      for (const [format, seed] of [
        ["mp3", mp3],
        ["flac", flac],
      ] as const) {
        const reopened = await savedAfter(backend, seed, (f) =>
          f.setProperties({
            ...(f.properties() as Record<string, string[]>),
            title: ["Edited"],
          }),
        );
        try {
          expect(
            {
              trackNumber: reopened.properties().trackNumber,
              totalTracks: reopened.properties().totalTracks,
            },
            `${backend}/${format}: the echo dropped the separate total`,
          ).toStrictEqual({ trackNumber: ["3/0"], totalTracks: ["12"] });
        } finally {
          reopened.dispose();
        }
      }
    }
  });

  // In a file that already contradicts itself, a changed number is still a
  // change: the pair wins, and only an unchanged pair is an echo.
  it("a changed pair in a self-contradicting file is written, on MP3 and FLAC", async () => {
    const mp3 = await mp3With({
      id3v2: [
        textFrame("TRCK", "3/12"),
        fieldsFrame("TXXX", ["TRACKTOTAL", "10"]),
        textFrame("TIT2", "Song"),
      ],
    });
    const flac = patchFlacComments(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      [
        ["DISCNUMBER", "1/2"],
        ["DISCTOTAL", "3"],
      ],
      ["DISCNUMBER", "DISCTOTAL"],
    );
    for (const backend of BACKENDS) {
      const mp3After = await savedAfter(backend, mp3, (f) =>
        f.setProperties({ trackNumber: ["5/12"], totalTracks: ["10"] }),
      );
      const flacAfter = await savedAfter(backend, flac, (f) =>
        f.setProperties({ discNumber: ["2/2"], totalDiscs: ["3"] }),
      );
      try {
        expect(
          {
            TRCK: frameTexts(mp3After.getId3v2Frames("TRCK")),
            track: mp3After.tag().track,
            discNumber: flacAfter.properties().discNumber,
          },
          `${backend}: the changed pair was discarded`,
        ).toStrictEqual({ TRCK: ["5/12"], track: 5, discNumber: ["2/2"] });
      } finally {
        mp3After.dispose();
        flacAfter.dispose();
      }
    }
  });

  // A tag that holds a field under an alias spelling holds the field: it is
  // updated (in the canonical spelling), never just deleted.
  it("FLAC: an ID3v2 holding a field under an alias spelling is updated", async () => {
    const totalSeed = await flacWithId3v2(
      [
        ["TRACKNUMBER", "3"],
        ["TRACKTOTAL", "12"],
      ],
      [fieldsFrame("TXXX", ["TOTALTRACKS", "12"])],
    );
    const artistSeed = await flacWithId3v2(
      [["ALBUMARTIST", "Old"]],
      [fieldsFrame("TXXX", ["ALBUM ARTIST", "Old"])],
    );
    for (const backend of BACKENDS) {
      const totalAfter = await savedAfter(backend, totalSeed, (f) =>
        f.tag().setTrack(3, 15),
      );
      const artistAfter = await savedAfter(backend, artistSeed, (f) =>
        f.setProperties({ albumArtist: ["New"] }),
      );
      try {
        expect(
          {
            totalTXXX: frameTexts(totalAfter.getId3v2Frames("TXXX")),
            totalTracks: totalAfter.properties().totalTracks,
            artistFrames: [
              ...frameTexts(artistAfter.getId3v2Frames("TPE2")),
              ...frameTexts(artistAfter.getId3v2Frames("TXXX")),
            ],
          },
          `${backend}: the alias-spelled copy was deleted, not updated`,
        ).toStrictEqual({
          totalTXXX: ["TRACKTOTAL\u000015"],
          totalTracks: ["15"],
          artistFrames: ["New"],
        });
      } finally {
        totalAfter.dispose();
        artistAfter.dispose();
      }
    }
  });

  it("TrueAudio/WAV: ID3v2 TRCK/TPOS pair updates fold totals", async () => {
    for (const format of ["tta", "wav"] as const) {
      const tlSeed = await TagLib.initialize({ forceWasmType: "emscripten" });
      const seedFile = await tlSeed.open(
        new Uint8Array(await readFile(FIXTURE_PATH[format])),
      );
      let seed: Uint8Array;
      try {
        seedFile.setProperties({
          TRACKNUMBER: ["3/10"],
          DISCNUMBER: ["1/2"],
        });
        expect(seedFile.save(), `${format}: seed save`).toStrictEqual(true);
        seed = seedFile.getFileBuffer();
      } finally {
        seedFile.dispose();
      }
      for (const backend of BACKENDS) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed.slice());
        let saved: Uint8Array;
        try {
          file.setProperties({
            TRACKTOTAL: ["12"],
            DISCTOTAL: ["3"],
          });
          expect(file.save(), `${backend}/${format}: save`).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(saved);
        try {
          expect(
            reopened.properties().trackNumber,
            `${backend}/${format}: TRCK total`,
          ).toStrictEqual(["3/12"]);
          expect(
            reopened.properties().discNumber,
            `${backend}/${format}: TPOS total`,
          ).toStrictEqual(["1/3"]);
          expect(
            reopened.getProperty("TRACKTOTAL"),
            `${backend}/${format}: no TXXX:TRACKTOTAL`,
          ).toBeUndefined();
          expect(reopened.getProperty("DISCTOTAL")).toBeUndefined();
        } finally {
          reopened.dispose();
        }
      }
    }
  });
});

// --- 4. APE scalar union fallback -------------------------------------------

describe("APE-family scalar union reads", () => {
  for (const format of [
    { name: "APE", path: "lib/taglib/tests/data/mac-399.ape" },
    { name: "WavPack", path: "lib/taglib/tests/data/click.wv" },
  ] as const) {
    it(`${format.name}: APEv2 TITLE + ID3v1 track/year reads 7/1998 on both backends`, async () => {
      const base = new Uint8Array(await readFile(format.path));
      const seed = cat(
        base,
        apev2Tag([apeItem("TITLE", "OnlyTitle")]),
        id3v1Tag({ year: "1998", track: 7, genre: 17 }),
      );
      for (const backend of BACKENDS) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(seed.slice());
        try {
          expect(
            file.properties().title,
            `${backend}: APEv2 TITLE`,
          ).toStrictEqual(["OnlyTitle"]);
          expect(
            file.tag().track,
            `${backend}: scalar track falls back to ID3v1`,
          ).toStrictEqual(7);
          expect(
            file.tag().year,
            `${backend}: scalar year falls back to ID3v1`,
          ).toStrictEqual(1998);
        } finally {
          file.dispose();
        }
      }
    });
  }
});

describe("round-8 physical owner precedence", () => {
  // ID3v1::Tag::render always writes the v1.1 layout, truncating a 30-byte
  // v1.0 comment, in every format that carries ID3v1. Save options are
  // MPEG-only, so "keep" must not change the outcome elsewhere
  // (taglib-kabx.21).
  const RENDERING_FORMATS = [
    { name: "FLAC", path: FIXTURE_PATH.flac },
    { name: "TrueAudio", path: "lib/taglib/tests/data/empty.tta" },
  ];
  // TagLib strips white space from what it shows, but not in the file.
  for (const comment30 of [
    "Recorded live in Paris, 1999. ",
    " BCDEFGHIJKLMNOPQRSTUVWXYZ0123",
    "  (c) 1999 Some Label",
  ]) {
    for (const format of [
      ...RENDERING_FORMATS,
      { name: "MP3", path: FIXTURE_PATH.mp3 },
    ]) {
      it(`${format.name}: a title edit keeps the ID3v1.0 comment ${JSON.stringify(comment30)}`, async () => {
        const seed = cat(
          new Uint8Array(await readFile(format.path)),
          id3v1Tag({ title: "V1Title", comment30, genre: 17 }),
        );
        for (const backend of BACKENDS) {
          const tl = await TagLib.initialize({ forceWasmType: backend });
          using file = await tl.open(seed.slice());
          file.tag().setTitle("Edited");
          expect(file.save(), backend).toBe(true);
          expect(
            new TextDecoder("latin1").decode(
              id3v1AtEnd(file.getFileBuffer())?.subarray(97, 127),
            ),
            backend,
          ).toBe(comment30.padEnd(30, "\0"));
        }
      });
    }
  }
  for (const format of RENDERING_FORMATS) {
    for (const options of [undefined, { id3v1: "keep" as const }]) {
      it(`${format.name}: a title edit keeps the 30-byte ID3v1.0 comment (save options ${JSON.stringify(options)})`, async () => {
        const comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
        const seed = cat(
          new Uint8Array(await readFile(format.path)),
          id3v1Tag({ title: "V1Title", comment30, genre: 17 }),
        );
        for (const backend of BACKENDS) {
          const tl = await TagLib.initialize({ forceWasmType: backend });
          const file = await tl.open(seed.slice());
          let saved: Uint8Array;
          try {
            file.tag().setTitle("Edited");
            expect(file.save(options), `${backend}: save`).toStrictEqual(true);
            saved = file.getFileBuffer();
          } finally {
            file.dispose();
          }
          expect(
            new TextDecoder("latin1").decode(
              id3v1AtEnd(saved)?.subarray(97, 127),
            ),
            `${backend}/${format.name}: the v1.0 comment keeps all 30 bytes`,
          ).toStrictEqual(comment30);
        }
      });
    }
  }

  // Owner decision 2026-12-16: every copy of an updated field is updated. The
  // FLAC ID3v1 footer holds a comment, so it follows the Xiph COMMENT edit; it
  // holds no track (byte 0), so TRACKNUMBER does not give it one. Its title
  // and genre are untouched.
  it("FLAC: a Xiph COMMENT edit updates the ID3v1 comment and leaves its other fields", async () => {
    const flac = new Uint8Array(await readFile(FIXTURE_PATH.flac));
    const comment30 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
    const block = id3v1Tag({
      title: "V1Title",
      comment30,
      genre: 17,
    });
    const seed = cat(flac, block);
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({
          TRACKNUMBER: ["9"],
          COMMENT: ["Xiph comment"],
        });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const v1 = id3v1AtEnd(saved);
      expect(v1, `${backend}: ID3v1 footer kept`).toBeDefined();
      const latin1 = new TextDecoder("latin1");
      const field = (offset: number, size: number) =>
        latin1.decode(v1!.subarray(offset, offset + size)).replace(/\0+$/, "");
      expect(
        {
          title: field(3, 30),
          comment: field(97, 28),
          track: v1![126],
          genre: v1![127],
        },
        `${backend}: ID3v1 after the edit`,
      ).toStrictEqual({
        title: "V1Title",
        comment: "Xiph comment",
        track: 0,
        genre: 17,
      });
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.properties().trackNumber,
          `${backend}: Xiph track edit persisted`,
        ).toStrictEqual(["9"]);
        expect(
          reopened.properties().comment,
          `${backend}: Xiph comment edit persisted`,
        ).toStrictEqual(["Xiph comment"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it("FLAC: a total update keeps every track value", async () => {
    const tlSeed = await TagLib.initialize({ forceWasmType: "emscripten" });
    const seedFile = await tlSeed.open(
      new Uint8Array(await readFile(FIXTURE_PATH.flac)),
    );
    let seed: Uint8Array;
    try {
      seedFile.setProperties({
        TRACKNUMBER: ["3/12", "4/12"],
      });
      expect(seedFile.save(), "seed save").toStrictEqual(true);
      seed = seedFile.getFileBuffer();
    } finally {
      seedFile.dispose();
    }
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ TRACKTOTAL: ["11"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          reopened.properties().trackNumber,
          `${backend}: a track value lost, or its old total kept`,
        ).toStrictEqual(["3", "4"]);
        expect(reopened.properties().totalTracks).toStrictEqual(["11"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it("MPEG: a total-only write keeps the ID3v1-only track number as the numerator", async () => {
    const seed = await mp3With({
      id3v2: [textFrame("TIT2", "Song")],
      id3v1: id3v1Tag({ title: "Song", track: 7, genre: 17 }),
    });
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ TRACKTOTAL: ["12"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        id3v1Track(saved),
        `${backend}: the total-only write broadcast a number edit to ID3v1`,
      ).toStrictEqual(7);
      const reopened = await tl.open(saved);
      try {
        expect(
          frameTexts(reopened.getId3v2Frames("TRCK")),
          `${backend}: the existing ID3v1 number was not retained`,
        ).toStrictEqual(["7/12"]);
        expect(reopened.properties().trackNumber).toStrictEqual(["7/12"]);
        expect(
          reopened.tag().track,
          `${backend}: scalar reader disagreed on pair ownership`,
        ).toStrictEqual(7);
      } finally {
        reopened.dispose();
      }
    }
  });

  it("MPEG: an explicit TRCK 0/10 owns the scalar even beside an ID3v1 track", async () => {
    const seed = await mp3With({
      id3v2: [textFrame("TRCK", "0/10"), textFrame("TIT2", "Song")],
      id3v1: id3v1Tag({ title: "Song", track: 7, genre: 17 }),
    });
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ TRACKTOTAL: ["12"] });
        expect(file.save(), `${backend}: save`).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(
          frameTexts(reopened.getId3v2Frames("TRCK")),
          `${backend}: explicit zero numerator was replaced`,
        ).toStrictEqual(["0/12"]);
        expect(
          reopened.tag().track,
          `${backend}: a present explicit-zero pair lost ownership`,
        ).toStrictEqual(0);
      } finally {
        reopened.dispose();
      }
    }
  });
});
