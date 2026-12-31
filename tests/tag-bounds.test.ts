/**
 * @fileoverview A file whose tag states a wrong size or position, one that reaches into the
 * audio, which is all still there: many players find it another way. A save replaces
 * as many bytes as the tag states, and deleted that audio or put the tag inside it
 * (taglib-mfmy.150). An MP4 whose last atom, the moov, states 0, "up to the end of the
 * file", is right as it is, and a save must keep it so (taglib-mfmy.149).
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const DATA = join(import.meta.dirname, "../lib/taglib/tests/data");
const text = (value: string) => Buffer.from(value, "latin1");
const syncsafe = (value: number) =>
  Buffer.from([21, 14, 7, 0].map((shift) => (value >> shift) & 0x7f));

/** An ID3v2 tag of one title, whose header states \a stated bytes, or what it has. */
function id3v2(padding: number, stated?: number, version = 4): Buffer {
  const title = text("\0Old");
  const frame = Buffer.concat([
    text("TIT2"),
    Buffer.from([0, 0, 0, title.length, 0, 0]),
    title,
  ]);
  const size = stated ?? frame.length + padding;
  return Buffer.concat([
    text("ID3"),
    Buffer.from([version, 0, 0]),
    syncsafe(size),
    frame,
    Buffer.alloc(padding),
  ]);
}

/** MPEG-1 layer III, 128 kbit/s, 44.1 kHz: 417 bytes each, none of them 0xFF inside. */
const mpegFrames = (count: number) =>
  Buffer.concat(
    Array.from({ length: count }, (_, i) =>
      Buffer.concat([
        Buffer.from([0xff, 0xfb, 0x90, 0x64]),
        Buffer.alloc(413, 1 + (i % 200)),
      ]),
    ),
  );

/** \a file with \a write done to a copy of it. */
function changed(file: Buffer, write: (copy: Buffer) => void): Buffer {
  const copy = Buffer.from(file);
  write(copy);
  expect(copy.equals(file)).toBe(false);
  return copy;
}

/** Where the size of the atom \a name stands. */
function atomAt(file: Buffer, name: string): number {
  const at = file.indexOf(name, 0, "latin1");
  expect(at).toBeGreaterThan(3);
  return at - 4;
}

const FRAME_AREA = 14 + 50;
const MP3 = mpegFrames(40);
const flac = await readFile(FIXTURE_PATH.flac);
const tta = await readFile(FIXTURE_PATH.tta);
/** The same without the ID3v2 tag it starts with. */
const ttaAudio = tta.subarray(tta.indexOf("TTA1", 0, "latin1"));
const wma = await readFile(FIXTURE_PATH.wma);
/** The WMA with \a more bytes stated for its header, and \a moreInLast for its last object. */
const wmaStating = (more: number, moreInLast: number) =>
  changed(wma, (copy) => {
    let last = 30;
    for (let i = 1; i < copy.readUInt32LE(24); i++) {
      last += Number(copy.readBigUInt64LE(last + 16));
    }
    expect(last + Number(copy.readBigUInt64LE(last + 16))).toBe(wmaSize);
    copy.writeBigUInt64LE(BigInt(wmaSize + more), 16);
    const size = copy.readBigUInt64LE(last + 16);
    copy.writeBigUInt64LE(size + BigInt(moreInLast), last + 16);
  });
const mka = await readFile(FIXTURE_PATH.mka);
const m4a = await readFile(join(DATA, "has-tags.m4a"));
const dsf = await readFile(join(DATA, "empty10ms.dsf"));
const wmaSize = Number(wma.readBigUInt64LE(16));

/** kiss-snippet.mka with tags of unknown size, which then go on to the end of the file. */
const endlessTags = changed(mka, (copy) => {
  const size = copy.lastIndexOf(Buffer.from("1254c367", "hex")) + 4;
  expect(copy[size] >> 6).toBe(1);
  copy.writeUInt16BE(0x7fff, size);
});
/** has-tags.m4a with audio behind its moov, as a file with fragments has it. */
const audioAtom = Buffer.concat([
  Buffer.from([0, 0, 16, 8]),
  text("mdat"),
  Buffer.alloc(4096, 9),
]);
const atomSize = (name: string, change: (size: number) => number) =>
  changed(Buffer.concat([m4a, audioAtom]), (copy) => {
    const at = atomAt(copy, name);
    copy.writeUInt32BE(change(copy.readUInt32BE(at)), at);
  });

const DAMAGED: [string, string, Buffer][] = [
  [
    "an ID3v2 tag that takes in some frames",
    "mp3",
    Buffer.concat([id3v2(50, FRAME_AREA + 4000), MP3]),
  ],
  [
    "an ID3v2 tag that takes in 10 bytes of the first frame",
    "mp3",
    Buffer.concat([id3v2(50, FRAME_AREA + 10), MP3]),
  ],
  [
    "an ID3v2.3 tag that takes in some frames",
    "mp3",
    Buffer.concat([id3v2(50, FRAME_AREA + 4000, 3), MP3]),
  ],
  [
    "an ID3v2 tag that goes past the end of the file",
    "mp3",
    Buffer.concat([id3v2(50, FRAME_AREA + 2 ** 21), MP3]),
  ],
  [
    "an ID3v2 tag that takes in the start of a FLAC",
    "mp3",
    Buffer.concat([id3v2(50, FRAME_AREA + 2 ** 21), flac]),
  ],
  // This one starts with a tag of its own.
  [
    "an ID3v2 tag that takes in the start of a TTA",
    "mp3",
    Buffer.concat([id3v2(50, FRAME_AREA + 2 ** 21), tta]),
  ],
  // The mark of the audio then stands across the stated end.
  ...[1, 2, 3].flatMap((over): [string, string, Buffer][] => [
    [
      `an ID3v2 tag that takes in ${over} bytes of a FLAC`,
      "flac",
      Buffer.concat([id3v2(50, FRAME_AREA + over), flac]),
    ],
    [
      `an ID3v2 tag that takes in ${over} bytes of a TTA`,
      "tta",
      Buffer.concat([id3v2(50, FRAME_AREA + over), ttaAudio]),
    ],
    [
      `an ID3v2 tag with other bytes that takes in ${over} bytes of a frame`,
      "mp3",
      Buffer.concat([id3v2(0, 14 + 300 + over), Buffer.alloc(300, 7), MP3]),
    ],
  ]),
  // The second tag, which TagLib does not see then, would be written over.
  ...[1, 3, 9, 10, 11, 20].flatMap((over): [string, string, Buffer][] => [
    [
      `an ID3v2 tag that takes in ${over} bytes of a second one`,
      "mp3",
      Buffer.concat([id3v2(50, FRAME_AREA + over), id3v2(50), MP3]),
    ],
    [
      `an ID3v2 tag that takes in ${over} bytes of a second one in a TTA`,
      "tta",
      Buffer.concat([id3v2(50, FRAME_AREA + over), id3v2(50), ttaAudio]),
    ],
  ]),
  ...[wmaSize + 4096, wmaSize + 1, wmaSize - 1, 30].map(
    (size): [string, string, Buffer] => [
      `a WMA header of ${size} bytes in place of ${wmaSize}`,
      "wma",
      changed(wma, (copy) => copy.writeBigUInt64LE(BigInt(size), 16)),
    ],
  ),
  // One object of the header states a wrong size too, so none leads to the audio.
  ...[2, 4096, -2].flatMap((more) =>
    [60000, more, -1].map((moreInLast): [string, string, Buffer] => [
      `a WMA header of ${more} bytes too many, with ${moreInLast} in its last object`,
      "wma",
      wmaStating(more, moreInLast),
    ]),
  ),
  ["Matroska tags that take in the audio", "mka", endlessTags],
  [
    "a moov that takes in the audio behind it",
    "m4a",
    atomSize("moov", (n) => n + 4104),
  ],
];

/** Those that TagLib does not open at all, so that a save cannot do harm. */
const NOT_OPENED: [string, Buffer][] = [
  [
    "a WMA header of 0 bytes",
    changed(wma, (copy) => copy.writeBigUInt64LE(0n, 16)),
  ],
  ...["udta", "meta", "ilst"].map((name): [string, Buffer] => [
    `an MP4 whose ${name} is longer than what holds it`,
    atomSize(name, (n) => n + 3000),
  ]),
  [
    "a DSF tag inside the audio",
    changed(dsf, (copy) => copy.writeBigUInt64LE(4096n, 20)),
  ],
  [
    "a DSF of half its size",
    changed(dsf, (copy) => copy.writeBigUInt64LE(BigInt(dsf.length >> 1), 12)),
  ],
];

const FLAC = await readFile(FIXTURE_PATH.flac);
type FlacBlock = { readonly type: number; readonly data: Buffer };
/** The metadata blocks of a FLAC, and the audio behind them. */
function flacParts(file: Buffer): { blocks: FlacBlock[]; audio: Buffer } {
  const blocks: FlacBlock[] = [];
  for (let at = 4, last = false; !last;) {
    last = (file[at] & 0x80) !== 0;
    const size = file.readUIntBE(at + 1, 3);
    blocks.push({
      type: file[at] & 0x7f,
      data: file.subarray(at + 4, at + 4 + size),
    });
    at += 4 + size;
    if (last) return { blocks, audio: file.subarray(at) };
  }
  throw new Error("no last block");
}
const { blocks: flacBlocks, audio: flacAudio } = flacParts(FLAC);
const damagedFlacAudio = changed(flacAudio, (copy) => {
  copy[4] ^= 1;
});
/** The FLAC with \a last as its last block, which states \a more bytes than it has. */
function flacEndingWith(last: FlacBlock, more: number, audio = flacAudio) {
  const kept = flacBlocks.filter(({ type }) => type === 0 || type === 4);
  const parts = [...kept, last].map((block, i) => {
    const isLast = i === kept.length;
    const header = Buffer.alloc(4);
    header.writeUIntBE(block.data.length + (isLast ? more : 0), 1, 3);
    header[0] = block.type | (isLast ? 0x80 : 0);
    return Buffer.concat([header, block.data]);
  });
  return Buffer.concat([text("fLaC"), ...parts, audio]);
}
const PADDING = { type: 1, data: Buffer.alloc(8192) };
const APPLICATION = { type: 2, data: Buffer.from("abcdSome data") };
/** Where the second frame stands in the audio. */
const SECOND_FRAME = 4876;
const number = (value: number, little = false) => {
  const bytes = Buffer.alloc(4);
  if (little) bytes.writeUInt32LE(value);
  else bytes.writeUInt32BE(value);
  return bytes;
};
const COMMENT = {
  type: 4,
  data: Buffer.concat([
    number(1, true),
    text("x"),
    number(1, true),
    number(9, true),
    text("TITLE=Old"),
  ]),
};
/** Without a catalog number, and with one track. */
const CUE = {
  type: 5,
  data: Buffer.concat([
    Buffer.alloc(395),
    Buffer.from([1]),
    Buffer.alloc(36, 1),
  ]),
};
const chunk = Buffer.concat([
  text("riffiXML"),
  number(8, true),
  text("<x></x> "),
]);
/** An ID3v1 tag, or an APE tag without fields. */
const endTag = (name: string) =>
  name === "TAG"
    ? Buffer.concat([text(name), Buffer.alloc(125)])
    : Buffer.concat([
        text(name),
        ...[2000, 32, 0, 0].map((value) => number(value, true)),
        Buffer.alloc(8),
      ]);
/** A picture that states `size` of its 500 bytes. */
const picture = (size: number) => ({
  type: 6,
  data: Buffer.concat([
    number(3),
    number(9),
    text("image/png"),
    ...[0, 1, 1, 24, 0, size].map((value) => number(value)),
    Buffer.alloc(500, 0x55),
  ]),
});
/** The FLAC with `first`, which takes in `second`, and padding. */
function flacSwallowing(first: FlacBlock, second: FlacBlock) {
  const header = number(second.data.length);
  header[0] = second.type;
  const data = Buffer.concat([first.data, header, second.data]);
  return flacStarting({ type: first.type, data });
}
function flacStarting(...blocks: FlacBlock[]) {
  const parts = [flacBlocks[0], ...blocks].map(({ type, data }) => {
    const header = number(data.length);
    header[0] = type;
    return Buffer.concat([header, data]);
  });
  const last = Buffer.concat([number(0x81000064), Buffer.alloc(100)]);
  return Buffer.concat([text("fLaC"), ...parts, last, flacAudio]);
}
/** Looks like the header of a frame, of a mono FLAC with 8 bits and 8 kHz. */
const OTHER_FRAME = Buffer.from([0xff, 0xf8, 0xc4, 0x02, 0x00, 0x86]);
DAMAGED.push(
  ...[1, 10, 5000, flacAudio.length].map((more): [string, string, Buffer] => [
    `FLAC padding of ${more} bytes too many`,
    "flac",
    flacEndingWith(PADDING, more),
  ]),
  [
    "a FLAC block without padding behind it that takes in audio",
    "flac",
    flacEndingWith(APPLICATION, 10),
  ],
  ...(
    [
      ["padding up to the second frame", flacEndingWith(PADDING, SECOND_FRAME)],
      // A FLAC without audio: TagLib does not save one with other bytes in its place.
      [
        "a TAG in place of the audio",
        flacEndingWith(PADDING, 0, endTag("TAG")),
      ],
      [
        "an APETAGEX in place of the audio",
        flacEndingWith(PADDING, 0, endTag("APETAGEX")),
      ],
      [
        "a picture that takes in the text",
        flacSwallowing(picture(500), COMMENT),
      ],
      ["text that takes in a picture", flacSwallowing(COMMENT, picture(500))],
      [
        "stray bytes in front of the audio",
        flacEndingWith(
          PADDING,
          0,
          Buffer.concat([Buffer.alloc(10), flacAudio]),
        ),
      ],
      ["text marked as a picture", flacStarting({ ...COMMENT, type: 6 })],
      ["a picture marked as text", flacStarting({ ...picture(500), type: 4 })],
      [
        "a cue sheet marked as text",
        flacStarting({ ...CUE, type: 4 }, COMMENT),
      ],
      [
        "a RIFF chunk that takes in the text",
        flacSwallowing({ type: 2, data: chunk }, COMMENT),
      ],
    ] as [string, Buffer][]
  ).map(([name, file]): [string, string, Buffer] => [
    `a FLAC with ${name}`,
    "flac",
    file,
  ]),
);

/** Unusual files that are right, or where nothing shows that they are not. */
const INTACT: [string, string, Buffer, Buffer][] = [
  // Up to the end of the meta, which they reach.
  ["MP4 tags of size 0", "m4a", atomSize("ilst", () => 0), audioAtom],
  // The header ends where the audio starts, so a save takes nothing from it.
  ...[60000, 100, 2, -1].map((more): [string, string, Buffer, Buffer] => [
    `a WMA whose last header object states ${more} bytes too many`,
    "wma",
    wmaStating(0, more),
    wma.subarray(wmaSize),
  ]),
  [
    "a WMA header without audio",
    "wma",
    wma.subarray(0, wmaSize),
    Buffer.alloc(0),
  ],
  ...(
    [
      ["a FLAC", flacEndingWith(PADDING, 0), flacAudio],
      [
        "a FLAC with a whole other one in a block",
        flacEndingWith(
          { type: 2, data: Buffer.concat([text("abcd"), FLAC]) },
          0,
        ),
        flacAudio,
      ],
      [
        "a FLAC with a damaged first frame and a block that looks like a frame",
        flacEndingWith(
          { type: 2, data: Buffer.concat([text("abcd"), OTHER_FRAME]) },
          0,
          damagedFlacAudio,
        ),
        damagedFlacAudio,
      ],
      [
        "a FLAC with other bytes in its padding",
        flacEndingWith({ type: 1, data: Buffer.alloc(500, 0xff) }, 0),
        flacAudio,
      ],
      [
        "a FLAC cut out of another, which starts with a later frame",
        flacEndingWith(PADDING, 0, flacAudio.subarray(SECOND_FRAME)),
        flacAudio.subarray(SECOND_FRAME),
      ],
      [
        "a FLAC with a picture that states less than it holds",
        flacStarting(COMMENT, picture(400)),
        flacAudio,
      ],
      [
        "a FLAC cut out of another, with a cover that holds what looks like a frame",
        flacEndingWith(
          {
            type: 6,
            data: Buffer.concat([
              picture(500).data.subarray(0, -100),
              flacAudio.subarray(0, 100),
            ]),
          },
          0,
          flacAudio.subarray(SECOND_FRAME),
        ),
        flacAudio.subarray(SECOND_FRAME),
      ],
      [
        "a FLAC with zeros behind its text",
        flacStarting({
          type: 4,
          data: Buffer.concat([COMMENT.data, Buffer.alloc(100)]),
        }),
        flacAudio,
      ],
      [
        "a FLAC without audio",
        flacEndingWith(PADDING, 0, Buffer.alloc(0)),
        Buffer.alloc(0),
      ],
    ] as [string, Buffer, Buffer][]
  ).map(([name, file, behind]): [string, string, Buffer, Buffer] => [
    name,
    "flac",
    file,
    behind,
  ]),
  ...(
    [
      ["zeros behind the tag", [id3v2(50), Buffer.alloc(300), MP3]],
      ["other bytes behind the tag", [id3v2(50), Buffer.alloc(3000, 7), MP3]],
      ["audio that starts inside a frame", [id3v2(50), MP3.subarray(5)]],
      [
        "audio that starts inside a frame, no padding",
        [id3v2(0), MP3.subarray(5)],
      ],
      ["a tag without padding", [id3v2(0), MP3]],
      [
        "other bytes in place of the padding",
        [id3v2(0, 14 + 300), Buffer.alloc(300, 7), MP3],
      ],
      ["two tags", [id3v2(50), id3v2(50), MP3]],
      ["a tag that took in an older one", [id3v2(0, 14 + 74), id3v2(50), MP3]],
      ["nothing but a tag", [id3v2(50)]],
      [
        "the header of an older, larger tag in its padding",
        [
          id3v2(20, 14 + 60),
          id3v2(0, 4000).subarray(0, 10),
          Buffer.alloc(30),
          MP3,
        ],
      ],
      [
        "such a header in its padding, and zeros behind it",
        [
          id3v2(20, 14 + 60),
          id3v2(0, 4000).subarray(0, 10),
          Buffer.alloc(130),
          MP3,
        ],
      ],
    ] as [string, Buffer[]][]
  ).map(([name, parts]): [string, string, Buffer, Buffer] => [
    name,
    "mp3",
    Buffer.concat(parts),
    parts.length > 1 ? parts.at(-1)! : Buffer.alloc(0),
  ]),
];

for (const backend of ["wasi", "emscripten"] as const) {
  const open = async (source: string | Uint8Array) =>
    (await TagLib.initialize({ forceWasmType: backend })).open(source);

  describe(`[${backend}] a tag with a wrong size or position`, () => {
    it.each(DAMAGED)("%s is not saved, from bytes", async (_, __, file) => {
      using audio = await open(new Uint8Array(file));
      audio.setProperties({ title: ["New"] });
      expectThrows(
        () => audio.save(),
        "SAVE_REFUSED",
        "wrong-size: The save was refused: The file states a wrong size or position",
      );
      expect(Buffer.from(audio.getFileBuffer()).equals(file)).toBe(true);
    });

    it.each(DAMAGED)("%s is not saved, by path", async (_, extension, file) => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-bounds-"));
      try {
        const path = join(dir, `file.${extension}`);
        await writeFile(path, file);
        {
          using audio = await open(path);
          audio.setProperties({ title: ["New"] });
          expectThrows(() => audio.save(), "SAVE_REFUSED");
        }
        expect((await readFile(path)).equals(file)).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it.each(NOT_OPENED)("%s is not opened", async (_, file) => {
      await expect(open(new Uint8Array(file))).rejects.toMatchObject({
        code: "INVALID_FORMAT",
      });
    });

    it.each(INTACT)("%s is saved", async (_, __, file, behind) => {
      using audio = await open(new Uint8Array(file));
      for (const title of ["New", "Longer ".repeat(400), "Last"]) {
        audio.setProperties({ title: [title] });
        audio.save();
      }
      const saved = Buffer.from(audio.getFileBuffer());
      expect(saved.subarray(saved.length - behind.length)).toStrictEqual(
        behind,
      );
      using again = await open(new Uint8Array(saved));
      expect(again.properties().title).toStrictEqual(["Last"]);
    });
  });

  describe(`[${backend}] a Speex file with stray bytes between its pages`, () => {
    // Behind the first page, TagLib does not find the comment. It stored no edit, and
    // save() returned true.
    it("is not saved", async () => {
      const file = await readFile(
        join(import.meta.dirname, "test-files/speex/kiss-snippet.spx"),
      );
      const second = file.indexOf("OggS", 4, "latin1");
      const stray = Buffer.concat([
        file.subarray(0, second),
        Buffer.alloc(7, 0x55),
        file.subarray(second),
      ]);
      using audio = await open(new Uint8Array(stray));
      expect(audio.audioProperties()?.sampleRate).toBeGreaterThan(0);
      audio.setProperties({ title: ["New"] });
      expectThrows(
        () => audio.save(),
        "SAVE_REFUSED",
        "unreadable-speex-comment: The save was refused: ",
      );
      expect(Buffer.from(audio.getFileBuffer()).equals(stray)).toBe(true);
    });
  });

  it(`[${backend}] a Speex file with an empty comment packet is saved`, async () => {
    const file = await readFile(
      join(import.meta.dirname, "test-files/speex/kiss-snippet.spx"),
    );
    const second = file.indexOf("OggS", 4, "latin1");
    const third = file.indexOf("OggS", second + 4, "latin1");
    const page = Buffer.concat([
      file.subarray(second, second + 26),
      Buffer.from([1, 0]),
    ]);
    using audio = await open(
      new Uint8Array(
        Buffer.concat([file.subarray(0, second), page, file.subarray(third)]),
      ),
    );
    audio.setProperties({ title: ["New"] });
    expect(audio.save()).toBe(true);
    using saved = await open(audio.getFileBuffer());
    expect(saved.getProperty("title")).toStrictEqual(["New"]);
  });

  describe(`[${backend}] an MP4 whose moov states 0, up to the end of the file`, () => {
    it("has one that reaches the end of the file after each save", async () => {
      const moov = atomAt(m4a, "moov");
      const end = moov + m4a.readUInt32BE(moov);
      const file = changed(m4a.subarray(0, end), (copy) =>
        copy.writeUInt32BE(0, moov),
      );
      using audio = await open(new Uint8Array(file));
      for (const title of ["New", "Longer ".repeat(400), "Last"]) {
        audio.setProperties({ title: [title] });
        audio.save();
        const saved = Buffer.from(audio.getFileBuffer());
        const at = atomAt(saved, "moov");
        expect(at + saved.readUInt32BE(at)).toBe(saved.length);
        expect(saved.subarray(0, at).equals(m4a.subarray(0, moov))).toBe(true);
        using again = await open(new Uint8Array(saved));
        expect(again.properties().title).toStrictEqual([title]);
      }
    });
  });
}
