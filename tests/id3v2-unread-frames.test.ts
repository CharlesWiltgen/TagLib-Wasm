/**
 * @fileoverview ID3v2 frames TagLib does not read, or reads cut short, and so
 * deletes or cuts in a save that changes nothing (taglib-mfmy.38). Every
 * format that can hold an ID3v2 tag is measured, since each reads it the same
 * way. Expectations are read from the saved bytes and from a second open.
 */

import { describe, expect, it } from "vite-plus/test";
import { cpuTime, expectThrows } from "./_assert-helpers.ts";
import { readFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import * as fc from "fast-check";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import type { Picture, SaveOptions } from "../src/types.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const enc = new TextEncoder();
const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const syncsafe = (n: number) =>
  Uint8Array.from([21, 14, 7, 0].map((shift) => (n >> shift) & 0x7f));
const plain = (n: number) =>
  Uint8Array.from([24, 16, 8, 0].map((shift) => (n >> shift) & 0xff));

const V24_DISCARD = 0x40;
const V23_DISCARD = 0x80;
const FOOTER = 0x10;
const EXTENDED = 0x40;
const UNSYNCHRONISED = 0x80;

type Version = 2 | 3 | 4;

function frame(
  version: Version,
  id: string,
  data: Uint8Array,
  {
    status = 0,
    format = 0,
    size,
  }: { status?: number; format?: number; size?: Uint8Array } = {},
): Uint8Array {
  if (version === 2) {
    return cat(enc.encode(id), plain(data.length).subarray(1), data);
  }
  const stated = version === 4 ? syncsafe(data.length) : plain(data.length);
  return cat(
    enc.encode(id),
    size ?? stated,
    Uint8Array.of(status, format),
    data,
  );
}

const text = (
  version: Version,
  id: string,
  value: string,
  status = 0,
): Uint8Array => frame(version, id, enc.encode(`\0${value}`), { status });

function tag(version: Version, flags: number, ...body: Uint8Array[]) {
  const content = cat(...body);
  const rest = cat(Uint8Array.of(version, 0, flags), syncsafe(content.length));
  const footer = flags & FOOTER ? cat(enc.encode("3DI"), rest) : cat();
  return cat(enc.encode("ID3"), rest, content, footer);
}

/** A picture whose bytes are \a data, sized as iTunes once did: plainly. */
const pictureWithPlainSize = (data: Uint8Array) => {
  const body = cat(enc.encode("\0image/png\0\u0003\0"), data);
  return frame(4, "APIC", body, { size: plain(body.length) });
};

/** 20,000 bytes without a run that looks like the next frame or padding. */
const noise = Uint8Array.from(
  { length: 20_000 },
  (_, i) => 0x80 | ((i * 31 + (i >> 8)) & 0x7f),
);

const ZERO_ENDED = cat(noise, new Uint8Array(1));

/** noise, with a small frame where its plain size, taken as syncsafe, ends. */
const LOOKALIKE = noise.slice();
const PICTURE_HEADER = 13;
const [high, low] = plain(PICTURE_HEADER + noise.length).subarray(2);
LOOKALIKE.set(
  frame(4, "TPE1", enc.encode("\0no")),
  ((high << 7) | low) - PICTURE_HEADER,
);

const title = (version: Version) =>
  text(version, version === 2 ? "TT2" : "TIT2", "T");
const padding = new Uint8Array(40);

const V24_COMPRESSED = 0x09;
const V24_LENGTH = 0x01;
const V23_COMPRESSED = 0x80;
const picture = (data: Uint8Array) =>
  cat(enc.encode("\0image/png\0\u0003\0"), data);
/** Compresses far better than 64:1, where TagLib stops. */
const FLAT = new Uint8Array(20_000).fill(0x5a);
/** Text of 200 characters, whose size reads as 328 when taken as plain. */
const LONG = "c".repeat(199);

/** Two frames whose IDs are ID3v2.2 names, which only ID3v2.3 converts. */
const INVALID = [text(4, "TCP ", "1"), text(4, "TS2\0", "Sort")];

interface Case {
  name: string;
  tag: Uint8Array;
  album?: string;
  picture?: Uint8Array;
  /** The picture's bytes in the file, where they are not its own. */
  stored?: Uint8Array;
  title?: string;
}

const CASES: readonly Case[] = [
  {
    name: "an ID3v2.4 frame flagged 'discard if the tag is altered'",
    tag: tag(4, 0, title(4), text(4, "TALB", "Album", V24_DISCARD), padding),
    album: "Album",
  },
  {
    name: "an ID3v2.3 frame flagged 'discard if the tag is altered'",
    tag: tag(3, 0, title(3), text(3, "TALB", "Album", V23_DISCARD), padding),
    album: "Album",
  },
  {
    name: "a short last frame in front of a footer",
    tag: tag(4, FOOTER, title(4), text(4, "TALB", "Album")),
    album: "Album",
  },
  {
    // 20 bytes: TagLib stops exactly there, and reads a shorter one.
    name: "a short only frame in front of a footer",
    tag: tag(4, FOOTER, text(4, "TALB", "The Album")),
    title: "",
    album: "The Album",
  },
  {
    name: "a short last ID3v2.2 frame",
    tag: tag(2, 0, title(2), text(2, "TAL", "Al")),
    album: "Al",
  },
  {
    name: "a short only ID3v2.2 frame",
    tag: tag(2, 0, text(2, "TAL", "Alb")),
    title: "",
    album: "Alb",
  },
  {
    name: "a last picture with a plain size",
    tag: tag(4, 0, title(4), pictureWithPlainSize(noise)),
    picture: noise,
  },
  {
    name: "a last picture with a plain size, and padding",
    tag: tag(4, 0, title(4), pictureWithPlainSize(noise), padding),
    picture: noise,
  },
  {
    name: "a last picture with a plain size that holds text",
    tag: tag(
      4,
      0,
      title(4),
      pictureWithPlainSize(enc.encode("P".repeat(20_000))),
    ),
    picture: enc.encode("P".repeat(20_000)),
  },
  {
    // Read as syncsafe, its size leads to the "frame" in the picture.
    name: "a picture with a plain size that holds what looks like a frame",
    tag: tag(
      4,
      0,
      title(4),
      pictureWithPlainSize(LOOKALIKE),
      text(4, "TALB", "Album"),
    ),
    picture: LOOKALIKE,
    album: "Album",
  },
  {
    name: "a last picture with a plain size that ends in a zero, and padding",
    tag: tag(4, 0, title(4), pictureWithPlainSize(ZERO_ENDED), padding),
    picture: ZERO_ENDED,
  },
  {
    // BASELINE: TagLib reads it. Its size read as plain would end in zeros too.
    name: "a last frame in front of padding with junk in it",
    tag: tag(
      4,
      0,
      title(4),
      frame(4, "TALB", enc.encode(`\0${"A".repeat(343)}`)),
      new Uint8Array(12),
      enc.encode("junk"),
      new Uint8Array(300),
    ),
    album: "A".repeat(343),
  },
  {
    // BASELINE, as above; here a frame that states too large a size follows.
    name: "a frame in front of a damaged one and padding",
    tag: tag(
      4,
      0,
      title(4),
      frame(4, "TALB", enc.encode(`\0${"A".repeat(330)}`)),
      frame(4, "TPE1", enc.encode("\0B"), { size: syncsafe(5000) }),
      new Uint8Array(300),
    ),
    album: "A".repeat(330),
  },
  ...[
    "tit3\0\0\0\u0005\0\0\0abcd",
    "COM\0junk",
    "3DI\u0004\0",
    "left over",
  ].map((junk): Case => ({
    // BASELINE: TagLib reads it. Read as plain, its size ends in the padding.
    name: `a last frame in front of junk and padding: ${JSON.stringify(junk)}`,
    tag: tag(
      4,
      0,
      title(4),
      text(4, "TALB", LONG),
      enc.encode(junk),
      new Uint8Array(1024),
    ),
    album: LONG,
  })),
  ...[padding, cat()].flatMap((behind): Case[] => [
    {
      name: `a compressed ID3v2.4 picture, ${behind.length} zeros behind it`,
      tag: tag(
        4,
        0,
        title(4),
        frame(
          4,
          "APIC",
          cat(syncsafe(FLAT.length + 13), deflateSync(picture(FLAT))),
          { format: V24_COMPRESSED },
        ),
        behind,
      ),
      picture: FLAT,
      stored: deflateSync(picture(FLAT)),
    },
    {
      // ID3v2.3 states the size as a plain number; TagLib reads a syncsafe one.
      name: `a compressed ID3v2.3 picture, ${behind.length} zeros behind it`,
      tag: tag(
        3,
        0,
        title(3),
        frame(
          3,
          "APIC",
          cat(plain(FLAT.length + 13), deflateSync(picture(FLAT))),
          { format: V23_COMPRESSED },
        ),
        behind,
      ),
      picture: FLAT,
    },
  ]),
  {
    name: "a picture whose data length is written as a plain number",
    tag: tag(
      4,
      0,
      title(4),
      frame(4, "APIC", cat(plain(noise.length + 13), picture(noise)), {
        format: V24_LENGTH,
      }),
      padding,
    ),
    picture: noise,
  },
  {
    // BASELINE: TagLib counts the size field in both versions.
    name: "an ID3v2.3 extended header whose size counts itself",
    tag: tag(
      3,
      EXTENDED,
      plain(10),
      Uint8Array.of(0, 0),
      plain(0),
      title(3),
      text(3, "TALB", "Album"),
    ),
    album: "Album",
  },
  {
    name: "an ID3v2.4 extended header whose size does not count itself",
    tag: tag(
      4,
      EXTENDED,
      syncsafe(2),
      Uint8Array.of(1, 0),
      title(4),
      text(4, "TALB", "Album"),
    ),
    album: "Album",
  },
  {
    // BASELINE: TagLib reads it. Read as plain, the album's size ends exactly
    // at the end of the tag, over the two frames behind it.
    name: "frames in front of junk that a plain size would cover",
    tag: tag(
      4,
      0,
      title(4),
      text(4, "TALB", LONG),
      text(4, "TPE1", "a".repeat(91)),
      text(4, "TPE2", "b"),
      enc.encode("left over"),
      new Uint8Array(128 - 102 - 12 - 9),
    ),
    album: LONG,
  },
  {
    // BASELINE: guards the reading of damaged tags.
    name: "a damaged ID3v2.3 tag with an extended header, up to the damage",
    tag: tag(
      3,
      EXTENDED,
      plain(6),
      Uint8Array.of(0, 0),
      plain(0),
      title(3),
      text(3, "TALB", "Album"),
      enc.encode("junk that is no frame"),
    ),
    album: "Album",
  },
  {
    name: "an ID3v2.3 tag with an extended header",
    tag: tag(
      3,
      EXTENDED,
      plain(6),
      Uint8Array.of(0, 0),
      plain(padding.length),
      title(3),
      text(3, "TALB", "Album"),
      padding,
    ),
    album: "Album",
  },
  {
    name: "an ID3v2.3 tag with a CRC in its extended header",
    tag: tag(
      3,
      EXTENDED,
      plain(10),
      Uint8Array.of(0x80, 0),
      plain(0),
      Uint8Array.of(0x12, 0x34, 0x56, 0x78),
      title(3),
      text(3, "TALB", "Album"),
    ),
    album: "Album",
  },
  {
    name: "an unsynchronised ID3v2.3 tag with an extended header",
    tag: tag(
      3,
      EXTENDED | UNSYNCHRONISED,
      plain(6),
      Uint8Array.of(0, 0),
      plain(0),
      title(3),
      frame(3, "TALB", Uint8Array.of(0, 0x41, 0xff, 0x42), {
        size: plain(4),
      }).subarray(0, 13),
      // 0xFF is followed by the stuffed zero of the unsynchronisation.
      Uint8Array.of(0, 0x42),
    ),
    album: "A\u00ffB",
  },
  {
    // BASELINE: TagLib reads it.
    name: "an ID3v2.4 tag with an extended header",
    tag: tag(
      4,
      EXTENDED,
      syncsafe(6),
      Uint8Array.of(1, 0),
      title(4),
      text(4, "TALB", "Album"),
    ),
    album: "Album",
  },
  {
    name: "an ID3v2.4 tag with an extended header and a footer",
    tag: tag(
      4,
      EXTENDED | FOOTER,
      syncsafe(6),
      Uint8Array.of(1, 0),
      title(4),
      text(4, "TALB", "Album"),
    ),
    album: "Album",
  },
  ...(
    [
      [4, "Txyz", "lower case"],
      [4, "TS2\0", "an ID3v2.2 name, which only ID3v2.3 converts"],
      [3, "T-X1", "a hyphen"],
      [2, "T-X", "a hyphen"],
    ] as const
  ).map(([version, id, what]) => ({
    name: `a frame behind an ID3v2.${version} one with an invalid ID: ${what}`,
    tag: tag(
      version,
      0,
      text(version, version === 2 ? "TT2" : "TIT2", "T"),
      frame(version, id, enc.encode("\0Value")),
      text(version, version === 2 ? "TAL" : "TALB", "Album"),
      padding,
    ),
    album: "Album",
  })),
  {
    name: "a frame behind two ID3v2.4 ones with an invalid ID",
    tag: tag(4, 0, title(4), ...INVALID, text(4, "TALB", "Album"), padding),
    album: "Album",
  },
  {
    name: "a frame behind an invalid ID and an ID3v2.2 name in ID3v2.3",
    tag: tag(
      3,
      0,
      title(3),
      text(3, "Txyz", "Value"),
      text(3, "TCP\0", "1"),
      text(3, "TALB", "Album"),
      padding,
    ),
    album: "Album",
  },
  {
    name: "a last picture with a plain size behind an invalid ID",
    tag: tag(
      4,
      0,
      title(4),
      ...INVALID,
      text(4, "TALB", "Album"),
      pictureWithPlainSize(noise),
      padding,
    ),
    album: "Album",
    picture: noise,
  },
  {
    name: "a short last frame behind an invalid ID, in front of a footer",
    tag: tag(4, FOOTER, title(4), ...INVALID, text(4, "TALB", "Album")),
    album: "Album",
  },
  {
    name: "a short last ID3v2.2 frame behind an invalid ID",
    tag: tag(2, 0, title(2), text(2, "T-X", "Value"), text(2, "TAL", "Al")),
    album: "Al",
  },
  {
    name: "a frame behind an invalid ID with a plain size",
    tag: tag(
      4,
      0,
      title(4),
      frame(4, "Txyz", noise.subarray(0, 300), { size: plain(300) }),
      text(4, "TALB", "Album"),
      padding,
    ),
    album: "Album",
  },
  {
    // Read as syncsafe, the size of 300 is 172.
    name: "frames behind one with a plain size, whose content holds what looks like an invalid ID and a valid one at the standard size",
    tag: tag(
      4,
      0,
      title(4),
      frame(
        4,
        "PRIV",
        cat(
          enc.encode("o\0"),
          noise.subarray(0, 170),
          text(4, "abcd", ""),
          text(4, "ABCD", ""),
          noise.subarray(0, 106),
        ),
        { size: plain(300) },
      ),
      text(4, "TALB", "Album"),
      padding,
    ),
    album: "Album",
  },
  {
    name: "a frame between an invalid ID and damage",
    tag: tag(
      4,
      0,
      title(4),
      ...INVALID,
      text(4, "TALB", "Album"),
      enc.encode("junk that is no frame"),
      text(4, "TPE1", "Artist"),
      padding,
    ),
    album: "Album",
  },
  {
    // BASELINE: nothing says where the junk ends, so the reading stops there.
    name: "no frame behind junk that leads to none",
    tag: tag(
      4,
      0,
      title(4),
      enc.encode("junk that is no frame"),
      text(4, "TALB", "Album"),
      padding,
    ),
  },
];

const ascii = (b: Uint8Array, at: number, length = 4) =>
  Buffer.from(b.subarray(at, at + length)).toString("latin1");
const u64 = (n: number, little: boolean) => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n), little);
  return out;
};
const u32 = (n: number, little: boolean) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, little);
  return out;
};
const even = (b: Uint8Array) => (b.length % 2 ? cat(b, new Uint8Array(1)) : b);

/** \a file without its leading ID3v2 tag. */
function withoutTag(file: Uint8Array): Uint8Array {
  if (ascii(file, 0, 3) !== "ID3") return file;
  const [a, b, c, d] = file.subarray(6, 10);
  return file.subarray(10 + ((a << 21) | (b << 14) | (c << 7) | d));
}

function inRiff(file: Uint8Array, id3: Uint8Array, little: boolean) {
  const chunk = cat(enc.encode("ID3 "), u32(id3.length, little), even(id3));
  const out = cat(file, chunk);
  out.set(u32(out.length - 8, little), 4);
  return out;
}

const read = async (path: string) => new Uint8Array(await readFile(path));

/** Each format's file holding \a id3 as its one ID3v2 tag. */
const FILES: Record<string, (id3: Uint8Array) => Promise<Uint8Array>> = {
  mp3: async (id3) => cat(id3, withoutTag(await read(FIXTURE_PATH.mp3))),
  tta: async (id3) => cat(id3, withoutTag(await read(FIXTURE_PATH.tta))),
  flac: async (id3) => cat(id3, withoutTag(await read(FIXTURE_PATH.flac))),
  wav: async (id3) =>
    inRiff(await read("tests/test-files/wav/synth-plain.wav"), id3, true),
  aiff: async (id3) =>
    inRiff(await read("lib/taglib/tests/data/empty.aiff"), id3, false),
  dsf: async (id3) => {
    const file = await read("lib/taglib/tests/data/empty10ms.dsf");
    const out = cat(file, id3);
    out.set(u64(out.length, true), 12);
    out.set(u64(file.length, true), 20);
    return out;
  },
  dff: async (id3) => {
    const file = await read("lib/taglib/tests/data/empty10ms.dff");
    const out = cat(
      file,
      enc.encode("ID3 "),
      u64(id3.length, false),
      even(id3),
    );
    out.set(u64(out.length - 12, false), 4);
    return out;
  },
};

async function shown(tl: TagLib, bytes: Uint8Array, formatIsFlac: boolean) {
  const file = await tl.open(bytes.slice());
  try {
    // FLAC shows its Vorbis comment first; the ID3v2 frames are the measure.
    const frames = (id: string) =>
      file
        .getId3v2Frames(id)
        .map((f) => Buffer.from(f.data.subarray(1)).toString("latin1"));
    const picture = file.getId3v2Frames("APIC")[0]?.data;
    const result = {
      title: frames("TIT2").join("|"),
      album: frames("TALB").join("|"),
      picture: picture === undefined ? 0 : picture.length - PICTURE_HEADER,
    };
    if (!formatIsFlac) {
      expect(file.properties().album ?? []).toStrictEqual(
        result.album === "" ? [] : [result.album],
      );
    }
    // Without an edit nothing would be written.
    file.setProperty("composer", "Edited");
    expect(file.save()).toStrictEqual(true);
    return { result, saved: file.getFileBuffer() };
  } finally {
    file.dispose();
  }
}

describe("ID3v2 frames TagLib passes over are read and kept", () => {
  for (const backend of BACKENDS) {
    for (const [format, build] of Object.entries(FILES)) {
      for (const c of CASES) {
        it(`[${backend}] ${format}: ${c.name}`, async () => {
          const tl = await TagLib.initialize({ forceWasmType: backend });
          const expected = {
            title: c.title ?? "T",
            album: c.album ?? "",
            picture: c.picture?.length ?? 0,
          };
          const first = await shown(tl, await build(c.tag), format === "flac");
          const second = await shown(tl, first.saved, format === "flac");
          expect({
            first: first.result,
            second: second.result,
            pictureKept:
              c.picture === undefined ||
              Buffer.from(second.saved).includes(
                Buffer.from(c.stored ?? c.picture),
              ),
          }).toStrictEqual({
            first: expected,
            second: expected,
            pictureKept: true,
          });
        });
      }
    }
  }
});

/**
 * Frames with plain sizes. Taken as syncsafe, each size leads to a frame that
 * leads into a long run of zeros, with junk behind it.
 */
function zeroRunTag(count: number, zeros: number): Uint8Array {
  const size = 600;
  const misread = 344;
  const end = count * (size + 10);
  const body = new Uint8Array(end + zeros + 4).fill(0x41, 0, end);
  for (let at = 0; at < end; at += size + 10) {
    body.set(cat(enc.encode("PRIV"), plain(size), new Uint8Array(2)), at);
    const decoy = at + 10 + misread;
    const run = plain(end - decoy - 10).slice();
    if (!run.some((byte) => byte > 0x7f)) run[3] |= 0x80;
    body.set(cat(enc.encode("PRIV"), run, new Uint8Array(2)), decoy);
  }
  body.set(enc.encode("junk"), end + zeros);
  return tag(4, 0, body);
}

/** A compressed frame. */
const PACKED = frame(
  4,
  "APIC",
  cat(syncsafe(FLAT.length + 13), deflateSync(picture(FLAT))),
  { format: V24_COMPRESSED },
);
const damagedZlib = () => {
  const bytes = PACKED.slice();
  bytes[bytes.length - 1] ^= 1;
  return bytes;
};

describe("a compressed frame that cannot be unpacked", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] keeps its bytes instead of being emptied`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = await FILES.mp3(tag(4, 0, title(4), damagedZlib()));
      const file = await tl.open(source.slice());
      try {
        file.setProperty("title", "New");
        const holdsIt = () =>
          Buffer.from(file.getFileBuffer()).includes(
            Buffer.from(damagedZlib()),
          );
        expect([file.save(), holdsIt()]).toStrictEqual([true, true]);
        file.removeId3v2Frames("APIC");
        expect([file.save(), holdsIt()]).toStrictEqual([true, false]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] does not hide the compressed frames behind it`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        await FILES.mp3(tag(4, 0, damagedZlib(), PACKED)),
      );
      const sizes = file.getPictures().map(({ data }) => data.length);
      file.dispose();
      expect(sizes).toStrictEqual([FLAT.length]);
    });

    it(`[${backend}] a small tag cannot unpack to gigabytes`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const bomb = deflateSync(new Uint8Array(4_000_000));
      const inner = cat(
        enc.encode("c1\0"),
        new Uint8Array(16),
        ...Array.from({ length: 200 }, () =>
          frame(4, "PRIV", cat(syncsafe(4_000_000), bomb), {
            format: V24_COMPRESSED,
          }),
        ),
      );
      const chapter = frame(
        4,
        "CHAP",
        cat(syncsafe(inner.length), deflateSync(inner)),
        { format: V24_COMPRESSED },
      );
      const start = cpuTime();
      const file = await tl.open(await FILES.mp3(tag(4, 0, chapter)));
      file.dispose();
      // 3.3 s and 2 GB without a limit for the whole tag.
      expect(cpuTime() - start).toBeLessThan(1500);
    });
  }
});

describe("a save that a frame prevents", () => {
  const START = "encrypted-frame: The save was refused: ";
  const LOCKED = enc.encode("\u0001secret!");
  const locked = (version: Version, id: string) =>
    frame(version, id, LOCKED, { format: version === 4 ? 0x04 : 0x40 });
  const packed = (megabytes: number) => {
    const size = megabytes * 1024 * 1024;
    const content = cat(syncsafe(size), deflateSync(new Uint8Array(size)));
    return frame(4, "PRIV", content, { format: V24_COMPRESSED });
  };
  const chapter = (...inside: Uint8Array[]) =>
    frame(4, "CHAP", cat(enc.encode("c1\0"), new Uint8Array(16), ...inside));
  const custom = (name: string) =>
    frame(4, "TXXX", enc.encode(`\u0003${name}\0value`));
  // A size that leads past the tag's end: such a tag is always written anew.
  const damage = frame(4, "TCOP", new Uint8Array(4), {
    size: Uint8Array.of(0, 0, 0x7f, 0x7f),
  });

  for (const backend of BACKENDS) {
    const open = async (container: keyof typeof FILES, source: Uint8Array) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(await FILES[container](source));
      file.setProperty("album", "New");
      return file;
    };
    const refusal = (file: AudioFile, id3v2Version: 3 | 4) => {
      const save = () => file.save({ id3v2Version });
      const { message } = expectThrows(save, "SAVE_REFUSED");
      return /^.*?(?=\. Nothing was written)/.exec(message)?.[0];
    };

    it(`[${backend}] names the frame and the one reason`, async () => {
      const seen: unknown[] = [];
      for (const [version, ...frames] of [
        [4, locked(4, "TPE1")],
        [4, frame(4, "TPE2", LOCKED, { format: V24_GROUPED })],
        [4, damagedZlib()],
        [4, packed(40), packed(40)],
        [2, frame(2, "XYZ", enc.encode("abc"))],
      ] as [Version, ...Uint8Array[]][]) {
        const file = await open("mp3", tag(version, 0, ...frames, padding));
        const message = refusal(file, version === 4 ? 3 : 4);
        seen.push(
          /^([a-z0-9-]+): .* (\w+) cannot be preserved: (.*?)\. /
            .exec(message!)
            ?.slice(1),
        );
        file.dispose();
      }
      expect(seen).toStrictEqual([
        ["encrypted-frame", "TPE1", "it is encrypted"],
        ["grouped-frame", "TPE2", "it belongs to a group of frames"],
        ["unreadable-frame", "APIC", "its content cannot be read"],
        [
          "frames-too-large",
          "PRIV",
          "the compressed frames of the file unpack to more than 64 MB",
        ],
        ["obsolete-frame", "XYZ", "it is from ID3v2.2 and has no newer name"],
      ]);
    });

    it(`[${backend}] advises the version that keeps the frame, and it does`, async () => {
      const seen: unknown[] = [];
      for (const [version, other] of [
        [4, 3],
        [3, 4],
      ] as const) {
        for (const inside of [false, true]) {
          if (inside && version === 3) continue;
          const kept = locked(version, "TPE1");
          const file = await open(
            "mp3",
            tag(version, 0, inside ? chapter(kept) : kept, padding),
          );
          const message = refusal(file, other);
          file.save({ id3v2Version: version });
          const bytes = Buffer.from(file.getFileBuffer());
          seen.push([message, bytes.includes(Buffer.from(kept))]);
          file.dispose();
        }
      }
      const why =
        "cannot be preserved: it is encrypted. To keep it, open the file and call";
      expect(seen).toStrictEqual([
        [`${START}ID3v2 frame TPE1 ${why} save({ id3v2Version: 4 })`, true],
        [
          `${START}ID3v2 frame TPE1 in a CHAP frame ${why} save({ id3v2Version: 4 })`,
          true,
        ],
        [`${START}ID3v2 frame TPE1 ${why} save({ id3v2Version: 3 })`, true],
      ]);
    });

    it(`[${backend}] says what else goes where only a removal helps`, async () => {
      const seen: unknown[] = [];
      for (const [container, id, ...frames] of [
        ["mp3", "TXXX", custom("a"), locked(4, "TXXX")],
        ["mp3", "CHAP", title(4), chapter(locked(4, "TIT2"))],
        ["flac", "TXXX", custom("a"), locked(4, "TXXX")],
      ] as [keyof typeof FILES, string, ...Uint8Array[]][]) {
        const file = await open(container, tag(4, 0, ...frames, damage));
        const message = refusal(file, 4);
        file.removeId3v2Frames(id);
        seen.push([container, message, file.save()]);
        file.dispose();
      }
      const removal = (id: string) =>
        `cannot be preserved: it is encrypted. To save without it, call removeId3v2Frames("${id}"), which removes every ${id} frame`;
      expect(seen).toStrictEqual([
        ["mp3", `${START}ID3v2 frame TXXX ${removal("TXXX")}`, true],
        [
          "mp3",
          `${START}ID3v2 frame TIT2 in a CHAP frame ${removal("CHAP")}`,
          true,
        ],
        ["flac", `${START}ID3v2 frame TXXX ${removal("TXXX")}`, true],
      ]);
    });
  }
});

describe("a tag made to be slow to read", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] opens in time linear in its size`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const open = async (bytes: Uint8Array) => {
        const start = cpuTime();
        (await tl.open(bytes)).dispose();
        return cpuTime() - start;
      };
      // 3.4 s when the zeros were read again for every frame.
      const single = await FILES.mp3(zeroRunTag(2000, 1_200_000));
      // 8 s when these frames escaped the limit on those of later tags.
      const later = cat(
        tag(4, 0, title(4)),
        tag(
          3,
          EXTENDED,
          plain(6),
          new Uint8Array(6),
          ...Array.from({ length: 10_000 }, (_, i) =>
            frame(3, "PRIV", enc.encode(`o${i}\0x`)),
          ),
        ),
        withoutTag(await read(FIXTURE_PATH.mp3)),
      );
      expect(await open(single)).toBeLessThan(500);
      expect(await open(later)).toBeLessThan(500);
    });
  }
});

// --- what an edit leaves alone ----------------------------------------------

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** Each frame of the one ID3v2 tag in \a file, as hex. */
function framesIn(file: Uint8Array, version = 4): string[] {
  const at = Buffer.from(file).indexOf(
    Buffer.from(cat(enc.encode("ID3"), Uint8Array.of(version, 0))),
  );
  const [a, b, c, d] = file.subarray(at + 6, at + 10);
  const end = at + 10 + ((a << 21) | (b << 14) | (c << 7) | d);
  const frames: string[] = [];
  for (let i = at + 10; i + 10 < end && file[i] !== 0;) {
    const [e, f, g, h] = file.subarray(i + 4, i + 8);
    const next = i + 10 + ((e << 21) | (f << 14) | (g << 7) | h);
    frames.push(hex(file.subarray(i, next)));
    i = next;
  }
  return frames;
}

const others = (frames: readonly string[], id = "TALB") =>
  frames.filter((f) => !f.startsWith(hex(enc.encode(id))));

const V24_GROUPED = 0x40;
const V24_ENCRYPTED = 0x04;
const V24_UNSYNCHRONISED = 0x02;
const V24_READ_ONLY = 0x10;

/** Frames whose bytes TagLib would not write again, whatever they mean. */
const UNTOUCHED: readonly Uint8Array[] = [
  frame(4, "TIT2", enc.encode("\0T\0")),
  frame(4, "TPE1", enc.encode("\u0007\0Grouped"), { format: V24_GROUPED }),
  frame(4, "TCOP", enc.encode("\u0001cipher"), { format: V24_ENCRYPTED }),
  frame(4, "TPE2", enc.encode("\0Kept"), {
    status: V24_DISCARD | V24_READ_ONLY,
  }),
  frame(4, "TIT3", Uint8Array.of(1, 0xff, 0, 0xfe, 0x41, 0), {
    format: V24_UNSYNCHRONISED,
  }),
  frame(4, "TSOP", cat(syncsafe(2), enc.encode("\0S")), { format: V24_LENGTH }),
  frame(4, "TCON", enc.encode("\0(17)Rock")),
  frame(4, "COMM", enc.encode("\0engd\0first\0second")),
  frame(4, "TYER", enc.encode("\x001999")),
  frame(4, "XYZW", enc.encode("unknown")),
  ...INVALID,
  frame(4, "APIC", cat(enc.encode("\0JPG\0\u0003front\0"), noise)),
  frame(4, "APIC", cat(syncsafe(20_013), deflateSync(picture(FLAT))), {
    format: V24_COMPRESSED,
  }),
];

describe("an edit leaves the bytes of every other ID3v2.4 frame", () => {
  for (const backend of BACKENDS) {
    const saved = async (
      source: Uint8Array,
      edit: (file: AudioFile) => unknown,
      options?: SaveOptions,
    ) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      try {
        edit(file);
        expect(file.save(options)).toStrictEqual(true);
        return file.getFileBuffer();
      } finally {
        file.dispose();
      }
    };
    const setAlbum = (file: AudioFile) => file.setProperty("album", "New");
    const album = text(4, "TALB", "Old");

    for (const [format, build] of Object.entries(FILES)) {
      it(`[${backend}] ${format}: whatever TagLib makes of them`, async () => {
        const source = await build(tag(4, 0, album, ...UNTOUCHED, padding));
        const once = await saved(source, setAlbum);
        const twice = await saved(once, (f) => f.setProperty("album", "Newer"));
        const frames = framesIn(twice);
        expect(others(frames)).toStrictEqual(UNTOUCHED.map(hex));
        expect(frames.length).toStrictEqual(UNTOUCHED.length + 1);
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(twice);
        expect(
          file.getId3v2Frames("TALB").map((f) => hex(f.data.subarray(1))),
        ).toStrictEqual([hex(enc.encode("Newer"))]);
        file.dispose();
      });
    }

    it(`[${backend}] also in a tag that only a version was asked for`, async () => {
      const source = await FILES.mp3(tag(4, 0, ...UNTOUCHED, padding));
      const out = await saved(source, () => {}, { id3v2Version: 4 });
      expect(framesIn(out)).toStrictEqual(UNTOUCHED.map(hex));
    });

    it(`[${backend}] a second picture leaves the first one's bytes`, async () => {
      // UTF-16, which TagLib-Wasm does not write.
      const front = frame(
        4,
        "APIC",
        cat(
          enc.encode("\u0001image/png\0\u0003"),
          Uint8Array.of(0xff, 0xfe, 0x46, 0, 0, 0),
          noise,
        ),
      );
      const source = await FILES.mp3(tag(4, 0, front, padding));
      const out = await saved(source, (file) =>
        file.setPictures([
          ...file.getPictures(),
          { mimeType: "image/png", type: "BackCover", data: noise },
        ]),
      );
      const frames = framesIn(out);
      expect(frames.length).toStrictEqual(2);
      expect(frames).toContain(hex(front));
    });

    it(`[${backend}] a second picture of one type joins behind the others`, async () => {
      for (const version of [3, 4] as const) {
        const cover = (type: number, mark: string) =>
          frame(
            version,
            "APIC",
            enc.encode(`\0image/png\0${String.fromCharCode(type)}\0${mark}`),
          );
        const source = await FILES.mp3(
          tag(version, 0, cover(4, "back"), cover(3, "front"), padding),
        );
        const out = await saved(
          source,
          (file) =>
            file.addPicture({
              mimeType: "image/png",
              type: "BackCover",
              data: enc.encode("new"),
            }),
          { id3v2Version: version },
        );
        // These sizes are the same in ID3v2.3.
        expect(framesIn(out, version), `ID3v2.${version}`).toStrictEqual(
          [cover(4, "back"), cover(3, "front"), cover(4, "new")].map(hex),
        );
      }
    });

    it(`[${backend}] the type of a picture counts, and its order`, async () => {
      const cover = (type: number) =>
        frame(
          4,
          "APIC",
          enc.encode(`\0image/png\0${String.fromCharCode(type)}\0same`),
        );
      const [other, front, back] = [0, 3, 4].map(cover);
      const write = async (
        stored: Uint8Array[],
        edit: (all: Picture[]) => Picture[],
      ) =>
        framesIn(
          await saved(await FILES.mp3(tag(4, 0, ...stored, padding)), (file) =>
            file.setPictures(edit(file.getPictures())),
          ),
        );
      expect([
        await write([other], ([p]) => [{ ...p, type: "FrontCover" }]),
        await write([front, back], ([, p]) => [p]),
        await write([front, back], (all) => all.reverse()),
      ]).toStrictEqual(
        [[front], [back], [back, front]].map((all) => all.map(hex)),
      );
    });

    it(`[${backend}] each protected picture keeps its bytes, and is not shown`, async () => {
      const locked = (mark: string) =>
        frame(4, "APIC", enc.encode(`\u0007\0image/png\0\u0003\0${mark}`), {
          format: V24_GROUPED,
        });
      const [one, two] = [locked("one"), locked("two")];
      const source = await FILES.mp3(tag(4, 0, one, two, padding));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      const shown = file.getPictures();
      file.dispose();
      const out = framesIn(
        await saved(source, (f) =>
          f.addPicture({
            mimeType: "image/png",
            data: enc.encode("\u0089PNGnew"),
            type: "BackCover",
            description: "",
          }),
        ),
      );
      const named = (f: string) =>
        f === hex(one) ? "one" : f === hex(two) ? "two" : f.slice(0, 8);
      // A grouped frame's content is not read (taglib-mfmy.86). A removal
      // reaches it, as it does an encrypted one (no-op-removals.test.ts).
      expect([shown, out.map(named)]).toStrictEqual([
        [],
        ["one", "two", hex(enc.encode("APIC"))],
      ]);
    });

    it(`[${backend}] a tag made to be slow is saved in good time`, async () => {
      const timed = async (
        source: Uint8Array,
        edit: (file: AudioFile) => unknown,
      ) => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(source);
        // Processor time: the clock also counts what else the machine does.
        const start = process.cpuUsage();
        edit(file);
        file.save();
        file.dispose();
        const { user, system } = process.cpuUsage(start);
        return (user + system) / 1000;
      };
      // 10 s when each frame was looked for among all others.
      const many = await FILES.mp3(
        tag(
          4,
          0,
          ...Array.from({ length: 4000 }, (_, i) =>
            frame(4, "PRIV", enc.encode(`o${i}\0x`)),
          ),
        ),
      );
      const reversed = (file: AudioFile) =>
        file.setId3v2Frames(
          "PRIV",
          file
            .getId3v2Frames("PRIV")
            .map((f) => f.data)
            .reverse(),
        );
      // 6 GB when a frame that cannot be read lifted the limit on inflating.
      const packed = cat(
        syncsafe(30_000_000),
        deflateSync(new Uint8Array(30_000_000)),
      );
      const bombs = await FILES.mp3(
        tag(
          4,
          0,
          album,
          ...Array.from({ length: 200 }, () =>
            cat(
              frame(4, "TIT3", cat()),
              frame(4, "PRIV", packed, { format: V24_COMPRESSED }),
            ),
          ),
        ),
      );
      expect(await timed(bombs, setAlbum)).toBeLessThan(3000);
      expect(await timed(many, reversed)).toBeLessThan(1000);
    });

    it(`[${backend}] a genre edit keeps parentheses in an ID3v2.3 tag`, async () => {
      const source = await FILES.mp3(tag(3, 0, title(3), padding));
      const edit = (file: AudioFile) => file.setProperty("genre", "(17)Rock");
      const out = await saved(source, edit, { id3v2Version: 3 });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(out);
      expect(file.getProperty("genre")).toStrictEqual(["(17)Rock"]);
      file.dispose();
    });

    it(`[${backend}] a protected ID3v2.3 text is not taken for the mood`, async () => {
      const grouped = frame(3, "TXXX", enc.encode("\u0003mood\0A"), {
        format: 0x20,
      });
      const source = await FILES.mp3(tag(3, 0, title(3), grouped, padding));
      const out = await saved(source, setAlbum, { id3v2Version: 3 });
      expect(framesIn(out, 3)).toContain(hex(grouped));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source);
      expect(file.getId3v2Frames("TMOO")).toStrictEqual([]);
      file.dispose();
    });

    it(`[${backend}] a DSDIFF file with two tags is not mixed up`, async () => {
      // TagLib reads the last one and writes the first.
      const one = tag(4, 0, title(4), text(4, "TALB", "First"), padding);
      const two = tag(4, 0, title(4), text(4, "TALB", "Second"), padding);
      const first = await FILES.dff(one);
      const source = cat(
        first,
        enc.encode("ID3 "),
        u64(two.length, false),
        even(two),
      );
      source.set(u64(source.length - 12, false), 4);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source);
      file.setProperty("title", "New");
      expectThrows(() => file.save(), "SAVE_FAILED");
      file.dispose();
    });

    it(`[${backend}] a raw date edit in an ID3v2.3 tag leaves one date`, async () => {
      const source = await FILES.mp3(
        tag(
          3,
          0,
          text(3, "TYER", "1999"),
          text(3, "TDAT", "0302"),
          text(3, "TIME", "1230"),
          padding,
        ),
      );
      const date = async (edit: (file: AudioFile) => unknown) => {
        const out = await saved(source, edit, { id3v2Version: 3 });
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(out);
        const shown = file.getProperty("date");
        file.dispose();
        const ids = framesIn(out, 3).map((f) =>
          Buffer.from(f.slice(0, 8), "hex").toString(),
        );
        return { shown, ids };
      };
      expect([
        await date((f) =>
          f.setId3v2Frames("TDRC", [enc.encode("\x002005-06-07")]),
        ),
        await date((f) => f.removeId3v2Frames("TDAT")),
      ]).toStrictEqual([
        { shown: ["2005-06-07"], ids: ["TYER", "TDAT"] },
        { shown: ["1999-02-03 12:30"], ids: ["TYER", "TDAT", "TIME"] },
      ]);
    });

    it(`[${backend}] a protected frame goes when it is removed or replaced`, async () => {
      const source = await FILES.mp3(tag(4, 0, ...UNTOUCHED, padding));
      const out = await saved(source, (file) => {
        file.removeId3v2Frames("TCOP");
        file.setProperty("artist", "New");
      });
      expect(others(others(framesIn(out), "TPE1"))).toStrictEqual(
        UNTOUCHED.filter((_, i) => i !== 1 && i !== 2).map(hex),
      );
    });

    it(`[${backend}] an unreadable frame that states its length keeps it`, async () => {
      // TagLib read the rest of the tag into such a frame, so an edit was
      // refused for it (taglib-mfmy.88).
      const stated = enc.encode("\u0001\0\0\0\u0008\u0003Locked!");
      const artist = text(4, "TPE1", "A");
      const frames = [
        frame(4, "TIT2", stated, { format: V24_ENCRYPTED | V24_LENGTH }),
        frame(4, "XYZW", stated, { format: V24_GROUPED | V24_LENGTH }),
      ];
      const kept = [];
      for (const locked of frames) {
        const source = await FILES.mp3(
          tag(4, 0, title(4), locked, artist, padding),
        );
        const file = await (
          await TagLib.initialize({ forceWasmType: backend })
        ).open(source);
        file.setProperty("album", "New");
        try {
          file.save();
          kept.push(others(framesIn(file.getFileBuffer()), "TALB"));
        } catch (error) {
          kept.push(String(error));
        } finally {
          file.dispose();
        }
      }
      expect(kept).toStrictEqual(
        frames.map((locked) => [title(4), locked, artist].map(hex)),
      );
    });

    it(`[${backend}] a grouped text frame is not read, nor copied into ID3v1`, async () => {
      // The group byte stands in front of the text encoding (taglib-mfmy.86).
      const body = enc.encode("\u0007\u0003Grouped");
      // With a stated length too, behind the group byte.
      const stated = enc.encode("\u0007\0\0\0\u0008\u0003Grouped");
      for (const [version, flag, data] of [
        [4, V24_GROUPED, body],
        [4, V24_GROUPED | V24_LENGTH, stated],
        [3, 0x20, body],
      ] as const) {
        const grouped = frame(version, "TIT2", data, { format: flag });
        const source = await FILES.mp3(
          tag(version, 0, text(version, "TPE1", "A"), grouped, padding),
        );
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(source.slice());
        const shown = [file.properties(), file.tag().title];
        file.dispose();
        const out = await saved(source, setAlbum, {
          id3v1: "write",
          id3v2Version: version,
        });
        expect(
          {
            shown,
            kept: framesIn(out, version).includes(hex(grouped)),
            id3v1: Buffer.from(out.subarray(-125, -95))
              .toString("latin1")
              .replaceAll("\0", ""),
          },
          `ID3v2.${version}, flags ${flag}`,
        ).toStrictEqual({
          shown: [{ artist: ["A"] }, ""],
          kept: true,
          id3v1: "",
        });
      }
    });

    it(`[${backend}] a damaged ID3v2.3 tag behind an extended header keeps its frames`, async () => {
      // The standard size field, 6, leads TagLib onto the padding size; the
      // frames are read again where they start (taglib-mfmy.38).
      const extended = cat(plain(6), Uint8Array.of(0, 0), plain(0));
      const source = await FILES.mp3(
        tag(
          3,
          EXTENDED,
          extended,
          title(3),
          enc.encode("junk!junk!"),
          new Uint8Array(30),
        ),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const read = async (bytes: Uint8Array) => {
        const file = await tl.open(bytes);
        const shown = file.getProperty("title");
        file.dispose();
        return shown;
      };
      const out = await saved(source, setAlbum, { id3v2Version: 3 });
      expect([await read(source), await read(out)]).toStrictEqual([
        ["T"],
        ["T"],
      ]);
    });

    it(`[${backend}] behind an extended header of either form, a damaged tag keeps its first frame`, async () => {
      // The size field counts itself here, against ID3v2.3; the frame behind the
      // first is damaged, so neither reading leads to a second. A flag no version
      // defines (0x04) changes nothing.
      const extended = cat(plain(10), Uint8Array.of(0, 0), plain(0));
      const genre = frame(3, "TCON", enc.encode("\u0000Jazz"));
      const source = await FILES.mp3(
        tag(
          3,
          EXTENDED | 0x04,
          extended,
          genre,
          enc.encode("garbage!!"),
          padding,
        ),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source);
      const shown = file.getProperty("genre");
      file.dispose();
      expect(shown).toStrictEqual(["Jazz"]);
    });

    it(`[${backend}] a CRC that looks like a frame ID hides no frame of a damaged tag`, async () => {
      // TagLib starts reading at the CRC of an ID3v2.3 extended header, and with
      // damage behind the first frame nothing leads further (taglib-mfmy.91).
      const extended = cat(
        plain(10),
        Uint8Array.of(0x80, 0),
        plain(0),
        enc.encode("Q7ZK"),
      );
      const source = await FILES.mp3(
        tag(3, EXTENDED, extended, title(3), enc.encode("junk!"), padding),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      const shown = file.getProperty("title");
      file.dispose();
      const out = framesIn(await saved(source, setAlbum));
      expect([shown, out.includes(hex(title(4)))]).toStrictEqual([["T"], true]);
    });

    it(`[${backend}] a tag of one empty frame is saved with it`, async () => {
      // TagLib's render drops a frame without content, and with it the one that
      // kept the room of the frames (taglib-mfmy.94).
      const empty = frame(4, "COMM", cat());
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const [format, options] of [
        ["flac", undefined],
        ["mp3", { id3v2Version: 4 }],
        ["wav", undefined],
      ] as const) {
        for (const behind of [cat(), padding]) {
          const file = await tl.open(
            await FILES[format](tag(4, 0, empty, behind)),
          );
          try {
            if (format === "flac") file.setProperty("lyricist", "New");
            if (format === "wav") file.setIxml("<NEW/>");
            const ok = file.save(options);
            expect(
              [
                ok,
                Buffer.from(file.getFileBuffer()).includes(Buffer.from(empty)),
              ],
              `${format}, ${behind.length} zeros`,
            ).toStrictEqual([true, true]);
          } finally {
            file.dispose();
          }
        }
      }
    });

    it(`[${backend}] a frame too short for the length it states stops no reading`, async () => {
      // TagLib makes no frame of it, and read none behind it (taglib-mfmy.85).
      const short = frame(4, "XXXX", enc.encode("ab"), { format: V24_LENGTH });
      const composer = text(4, "TCOM", "Composer");
      const source = await FILES.mp3(
        tag(4, 0, title(4), short, composer, padding),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      const shown = file.getProperty("composer");
      file.dispose();
      const out = framesIn(await saved(source, setAlbum));
      expect([
        shown,
        out.includes(hex(short)),
        out.includes(hex(composer)),
      ]).toStrictEqual([["Composer"], true, true]);
    });

    it(`[${backend}] removing ID3v1 writes no value over a frame that cannot be read`, async () => {
      const v1 = new Uint8Array(128);
      v1.set(enc.encode("TAG"));
      v1.set(enc.encode("V1Title"), 3);
      v1[127] = 255;
      const tl = await TagLib.initialize({ forceWasmType: backend });
      for (const [version, flag] of [
        [4, V24_ENCRYPTED],
        [3, 0x40],
      ] as const) {
        const locked = frame(
          version,
          "TIT2",
          enc.encode("\u0081\u0003secret"),
          { format: flag },
        );
        const source = cat(
          (
            await FILES.mp3(
              tag(version, 0, text(version, "TALB", "Al"), locked, padding),
            )
          ).slice(),
          v1,
        );
        const file = await tl.open(source.slice());
        try {
          const ids = () => file.getId3v2Frames().map((f) => f.id);
          const before = ids();
          expect(() => file.save({ id3v1: "remove" }), `v2.${version}`).toThrow(
            /TIT2/,
          );
          // A refused save changes nothing, in the file or in the handle.
          expect(
            [Buffer.compare(file.getFileBuffer(), source), ids()],
            `v2.${version}`,
          ).toStrictEqual([0, before]);
        } finally {
          file.dispose();
        }
      }
    });

    it(`[${backend}] removing ID3v1 is refused only for a frame its value replaces`, async () => {
      // One place decides which frames a value replaces (taglib-mfmy.93).
      const v1 = (at: number, value: string) => {
        const block = new Uint8Array(128);
        block.set(enc.encode("TAG"));
        block.set(enc.encode(value), at);
        block[127] = 255;
        return block;
      };
      const locked = (version: 3 | 4, id: string, format: number) =>
        frame(version, id, enc.encode("\u0007\u0003engsecret"), { format });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const outcomes: unknown[] = [];
      for (const [version, id, format, block] of [
        // Such a comment does not say whether it is the one ID3v1 has: it stays.
        [4, "COMM", V24_ENCRYPTED, v1(97, "V1Comment")],
        [4, "COMM", V24_GROUPED, v1(97, "V1Comment")],
        // A date takes the place of the day and the time.
        [3, "TDAT", 0x40, v1(93, "1999")],
        [3, "TIME", 0x40, v1(93, "1999")],
      ] as const) {
        const kept = locked(version, id, format);
        const source = cat(
          await FILES.mp3(
            tag(version, 0, text(version, "TALB", "Al"), kept, padding),
          ),
          block,
        );
        const file = await tl.open(source);
        let outcome: unknown;
        try {
          outcome = file.save({ id3v1: "remove", id3v2Version: version });
        } catch (error) {
          const { message } = error as Error;
          outcome = /^([\w-]+): .*ID3v2 frame (\w+)/.exec(message)?.slice(1);
        }
        const out = file.getFileBuffer();
        outcomes.push([
          outcome,
          framesIn(out, version).includes(hex(kept)),
          file.getProperty("comment"),
        ]);
        file.dispose();
      }
      expect(outcomes).toStrictEqual([
        [true, true, ["V1Comment"]],
        [true, true, ["V1Comment"]],
        [["id3v1-conflict", "TDAT"], true, undefined],
        [["id3v1-conflict", "TIME"], true, undefined],
      ]);
    });

    it(`[${backend}] ID3v1 takes one genre a TCON names twice`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const genres: number[] = [];
      for (const values of ["17\u0000Rock", "Rock\u0000Rock"]) {
        const source = await FILES.mp3(
          tag(
            4,
            0,
            title(4),
            frame(4, "TCON", enc.encode(`\u0000${values}`)),
            padding,
          ),
        );
        const out = await saved(source, setAlbum, { id3v1: "write" });
        genres.push(out[out.length - 1]);
      }
      expect(genres).toStrictEqual([17, 17]);
    });

    it(`[${backend}] for a TXXX without any text`, async () => {
      const bodies = [[0], [3, 0], [3, 0, 0], [1, 0xff, 0xfe, 0, 0]];
      const frames = bodies.map((body) =>
        frame(4, "TXXX", Uint8Array.from(body)),
      );
      const source = await FILES.mp3(tag(4, 0, ...frames, album));
      expect(others(framesIn(await saved(source, setAlbum)))).toStrictEqual(
        frames.map(hex),
      );
    });

    it(`[${backend}] for any frames`, async () => {
      const ids =
        "TIT2 TPE1 TCON TXXX COMM USLT APIC PRIV GEOB WOAF UFID POPM TDRC TRCK CHAP CTOC TYER TDAT TIPL RVA2 SYLT ETCO XYZW";
      const anyFrame = fc
        .record({
          id: fc.constantFrom(...ids.split(" ")),
          status: fc.constantFrom(0, 0, V24_DISCARD, V24_READ_ONLY),
          // Every mix of the format flags: grouping 0x40, compression 8,
          // encryption 4, unsynchronisation 2, a stated length 1.
          format: fc
            .integer({ min: 0, max: 31 })
            .map((m) => (m & 16 ? 0x40 : 0) | (m & 0x0f)),
          body: fc.uint8Array({ minLength: 1, maxLength: 300 }),
        })
        .map(({ id, body, ...flags }) => frame(4, id, body, flags));
      await fc.assert(
        fc.asyncProperty(
          fc.array(anyFrame, { maxLength: 12 }),
          async (frames) => {
            const source = await FILES.mp3(tag(4, 0, ...frames, album));
            expect(
              others(framesIn(await saved(source, setAlbum))),
            ).toStrictEqual(frames.map(hex));
          },
        ),
        // Data integrity, but each run opens and saves a file.
        { numRuns: 200 },
      );
    });
  }
});
