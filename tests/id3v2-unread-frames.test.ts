/**
 * @fileoverview ID3v2 frames TagLib does not read, or reads cut short, and so
 * deletes or cuts in a save that changes nothing (taglib-mfmy.38). Every
 * format that can hold an ID3v2 tag is measured, since each reads it the same
 * way. Expectations are read from the saved bytes and from a second open.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { TagLib } from "../src/taglib.ts";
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

interface Case {
  name: string;
  tag: Uint8Array;
  album?: string;
  picture?: Uint8Array;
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
              Buffer.from(second.saved).includes(Buffer.from(c.picture)),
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

/** Compressed frames that a save cannot write back as they were. */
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
    it(`[${backend}] refuses the save instead of being emptied`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = await FILES.mp3(tag(4, 0, title(4), damagedZlib()));
      const file = await tl.open(source.slice());
      try {
        file.setProperty("title", "New");
        expect(() => file.save()).toThrow(/APIC/);
        file.removeId3v2Frames("APIC");
        expect(file.save()).toBe(true);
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
      const start = performance.now();
      const file = await tl.open(await FILES.mp3(tag(4, 0, chapter)));
      file.dispose();
      // 3.3 s and 2 GB without a limit for the whole tag.
      expect(performance.now() - start).toBeLessThan(1500);
    });
  }
});

describe("a tag made to be slow to read", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] opens in time linear in its size`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const open = async (bytes: Uint8Array) => {
        const start = performance.now();
        (await tl.open(bytes)).dispose();
        return performance.now() - start;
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
