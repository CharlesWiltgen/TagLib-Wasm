/**
 * @fileoverview An edit of a FLAC keeps the bytes of every metadata block that it does not
 * concern: of any type, any number of them, and also one that TagLib cannot read
 * (src/capi/taglib_flac_save.h).
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { clearTags } from "../src/simple/index.ts";
import { setBufferMode } from "../src/simple/config.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { walkFlac } from "../src/taglib/media-ranges.ts";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

type Block = readonly [type: number, data: Buffer];
const PADDING = 1;
const APPLICATION = 2;
const SEEKTABLE = 3;
const COMMENT = 4;
const CUESHEET = 5;
const PICTURE = 6;
const RESERVED = 100;

const latin1 = (text: string) => Buffer.from(text, "latin1");
const u32 = (value: number, little = false) => {
  const bytes = Buffer.alloc(4);
  if (little) bytes.writeUInt32LE(value);
  else bytes.writeUInt32BE(value);
  return bytes;
};

/**
 * The metadata blocks of a FLAC file without ID3 tags, and its audio. A header has 24 bits
 * for a size, too few for `large` ones, which are recognized by their content.
 */
function parse(
  file: Uint8Array,
  large: readonly Buffer[] = [],
): { blocks: Block[]; audio: Buffer } {
  const bytes = Buffer.from(file);
  const blocks: Block[] = [];
  let at = 4;
  for (let last = false; !last;) {
    const head = bytes.readUInt32BE(at);
    const whole = large.find((data) =>
      bytes.subarray(at + 4, at + 4 + data.length).equals(data),
    );
    const end = at + 4 + (whole?.length ?? head & 0xffffff);
    last = head >>> 31 === 1;
    blocks.push([(head >>> 24) & 0x7f, bytes.subarray(at + 4, end)]);
    at = end;
  }
  return { blocks, audio: bytes.subarray(at) };
}

function build(blocks: readonly Block[], audio: Uint8Array): Buffer {
  const parts = blocks.map(([type, data], index) => {
    const last = index === blocks.length - 1 ? 0x80 : 0;
    return Buffer.concat([
      u32((type | last) * 0x1000000 + (data.length & 0xffffff)),
      data,
    ]);
  });
  return Buffer.concat([latin1("fLaC"), ...parts, audio]);
}

function comment(...fields: string[]): Buffer {
  const entries = fields.map((field) => {
    const text = Buffer.from(field);
    return Buffer.concat([u32(text.length, true), text]);
  });
  return Buffer.concat([
    u32(3, true),
    latin1("abc"),
    u32(fields.length, true),
    ...entries,
  ]);
}

/** A picture block that states `length` bytes of image, and then holds `image`. */
function picture(
  type: number,
  description: Buffer,
  image: string,
  length = image.length,
): Buffer {
  return Buffer.concat([
    u32(type),
    u32(9),
    latin1("image/png"),
    u32(description.length),
    description,
    ...[1, 1, 24, 0, length].map((value) => u32(value)),
    latin1(image),
  ]);
}

const chunk = (id: string, data: Buffer) =>
  Buffer.concat([latin1(`riff${id}`), u32(data.length, true), data]);

const FIRST: Block = [COMMENT, comment("title=Old", "Artist=A")];
const SECOND: Block = [COMMENT, comment("TITLE=Second", "ONLY=here")];
const FRONT: Block = [PICTURE, picture(3, latin1("front"), "front image")];
/** TagLib reads its Latin-1 description as empty. */
const BACK: Block = [PICTURE, picture(4, latin1("R\xfcckseite"), "back")];
/** States one byte more than it holds, as some taggers write. */
const TOO_LONG: Block = [PICTURE, picture(3, latin1("cover"), "cover", 6)];
/** States an image of `length` bytes, and holds more. */
const tooShort = (length: number): Block => [
  PICTURE,
  picture(4, latin1("R\xfcckseite"), "back and more", length),
];
const NONSENSE: Block = [PICTURE, Buffer.alloc(40, 0xff)];
const IXML: Block = [
  APPLICATION,
  Buffer.concat([latin1("iXML"), Buffer.from("<A/>")]),
];
const IXML_LATIN1: Block = [APPLICATION, chunk("iXML", latin1("<\xfc/>"))];
const BEXT: Block = [
  APPLICATION,
  Buffer.concat([latin1("bext"), Buffer.alloc(602, 65)]),
];
const BEXT_2: Block = [APPLICATION, chunk("bext", Buffer.alloc(602, 66))];
const OTHERS: Block[] = [
  [RESERVED, latin1("reserved")],
  [SEEKTABLE, Buffer.alloc(18, 1)],
  [SEEKTABLE, Buffer.alloc(18, 2)],
  [CUESHEET, Buffer.alloc(396, 3)],
  [CUESHEET, Buffer.alloc(396, 4)],
  [APPLICATION, latin1("testother")],
  [APPLICATION, chunk("LIST", latin1("adtl"))],
];

/** The blocks but STREAMINFO and PADDING, in an order that no save decides. */
const listed = (blocks: readonly Block[]) =>
  blocks
    .filter(([type]) => type !== 0 && type !== PADDING)
    .map(([type, data]) => `${type} ${data.toString("latin1")}`)
    .sort();
const without = (blocks: readonly Block[], ...gone: Block[]) =>
  blocks.filter((block) => !gone.includes(block));

const newPicture = (type: "FrontCover" | "BackCover") => ({
  mimeType: "image/png",
  data: new Uint8Array(latin1("new")),
  type,
  description: "",
});
const NEW_FRONT: Block = [
  PICTURE,
  Buffer.concat([
    u32(3),
    u32(9),
    latin1("image/png"),
    ...[0, 0, 0, 0, 0, 3].map((value) => u32(value)),
    latin1("new"),
  ]),
];

for (const backend of ["wasi", "emscripten"] as const) {
  for (const from of ["bytes", "path"] as const) {
    describe(`[${backend}, from ${from}] an edit of a FLAC`, () => {
      const open = (source: Uint8Array | string) =>
        TagLib.initialize({ forceWasmType: backend }).then((tl) =>
          tl.open(source),
        );

      /** The blocks of a file that held `blocks`, after `edit`. */
      async function edited(
        blocks: readonly Block[],
        edit: (file: AudioFile) => void,
      ): Promise<string[]> {
        return listed(await blocksAfter(blocks, edit));
      }

      async function blocksAfter(
        blocks: readonly Block[],
        edit: (file: AudioFile) => void,
      ): Promise<Block[]> {
        const fixture = parse(await readFile(FIXTURE_PATH.flac));
        const info = fixture.blocks[0];
        const source = build([info, ...blocks], fixture.audio);
        const dir = await mkdtemp(join(tmpdir(), "taglib-flac-"));
        try {
          const path = join(dir, "test.flac");
          await writeFile(path, source);
          using file = await open(from === "path" ? path : source);
          edit(file);
          if (from === "path") await file.saveToFile();
          else file.save();
          const saved = parse(
            from === "path" ? await readFile(path) : file.getFileBuffer(),
          );
          expect(saved.audio.equals(fixture.audio)).toBe(true);
          expect(saved.blocks[0]).toStrictEqual(info);
          return saved.blocks;
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }

      it("of a text field keeps all blocks but the first comment", async () => {
        const kept = [
          NONSENSE,
          IXML_LATIN1,
          BEXT,
          ...OTHERS,
          SECOND,
          FRONT,
          TOO_LONG,
          BACK,
          IXML,
          BEXT_2,
        ];
        const left = await edited([FIRST, ...kept], (file) =>
          file.tag().setTitle("New"),
        );
        expect(left).toStrictEqual(
          listed([[COMMENT, comment("ARTIST=A", "TITLE=New")], ...kept]),
        );
      });

      it("of a file without a comment keeps its blocks", async () => {
        const kept = [TOO_LONG, BACK, IXML_LATIN1, BEXT];
        const left = await edited(kept, (file) => file.tag().setTitle("New"));
        expect(left).toEqual(expect.arrayContaining(listed(kept)));
        expect(left).toHaveLength(kept.length + 1);
      });

      it("that removes or replaces pictures takes those in a second comment too", async () => {
        const image = picture(3, latin1("front"), "front image");
        const text = ["TITLE=Second", "ONLY=here"];
        const second = comment(
          text[0],
          `metadata_block_picture=${image.toString("base64")}`,
          "COVERART=QUJD",
          "COVERARTMIME=image/png",
          text[1],
        );
        const blocks: Block[] = [FIRST, [COMMENT, second], BACK];
        expect([
          await edited(blocks, (file) => file.tag().setTitle("Old")),
          await edited(blocks, (file) =>
            file.addPicture(newPicture("FrontCover")),
          ),
          await edited(blocks, (file) => file.removePictures()),
          await edited(blocks.slice(0, 2), (file) => file.removePictures()),
          await edited(blocks, (file) =>
            file.setPictures([newPicture("FrontCover")]),
          ),
        ]).toStrictEqual([
          listed(blocks),
          listed([...blocks, NEW_FRONT]),
          listed([FIRST, SECOND]),
          listed([FIRST, SECOND]),
          listed([FIRST, SECOND, NEW_FRONT]),
        ]);
      });

      // A damaged type or size can make padding of other blocks.
      it("keeps padding that is not all zeros", async () => {
        const text: Block = [PADDING, SECOND[1]];
        const left = await blocksAfter([text, FIRST, FRONT], (file) =>
          file.tag().setTitle("New"),
        );
        expect(left.filter(([type]) => type === PADDING)).toStrictEqual([
          text,
          [PADDING, expect.anything()],
        ]);
      });

      // Other programs read a picture by its stated length, and find no next block behind it.
      it.each([
        ["more", TOO_LONG],
        ["less", tooShort(4)],
        ["nothing", tooShort(0)],
      ])(
        "keeps a picture that states %s and does not fit its block, as the last",
        async (_, misfit) => {
          const left = await blocksAfter([FIRST, misfit, FRONT], (file) =>
            file.tag().setTitle("New"),
          );
          expect(left.slice(2)).toStrictEqual([
            FRONT,
            [PADDING, expect.anything()],
            misfit,
          ]);
        },
      );

      it("that adds a picture keeps all blocks", async () => {
        const kept = [FIRST, SECOND, FRONT, NONSENSE, BACK, IXML];
        expect(
          await edited(kept, (file) =>
            file.addPicture(newPicture("FrontCover")),
          ),
        ).toStrictEqual(listed([...kept, NEW_FRONT]));
      });

      it("that removes or replaces pictures takes those not readable too", async () => {
        const blocks = [FIRST, FRONT, TOO_LONG, NONSENSE, BACK, SECOND, IXML];
        const others = without(blocks, FRONT, TOO_LONG, NONSENSE);
        const alone = [FIRST, TOO_LONG];
        const unchanged = (file: AudioFile) => {
          file.setPictures(file.getPictures());
          file.tag().setTitle("Old");
        };
        expect([
          await edited(blocks, (file) => file.removePictures()),
          await edited(alone, (file) => file.removePictures()),
          await edited(alone, (file) => file.setPictures([])),
          await edited(blocks, (file) =>
            file.setPictures([
              newPicture("FrontCover"),
              ...file.getPictures().filter(({ type }) => type === "BackCover"),
            ]),
          ),
          await edited(blocks, unchanged),
        ]).toStrictEqual([
          listed(without(others, BACK)),
          listed([FIRST]),
          listed([FIRST]),
          listed([...others, NEW_FRONT]),
          listed(blocks),
        ]);
      });

      it("of iXML or bext takes all blocks of that kind", async () => {
        const blocks = [FIRST, IXML, BEXT, IXML_LATIN1, BEXT_2, TOO_LONG];
        expect([
          await edited(blocks, (file) => file.setIxml("<B/>")),
          await edited(blocks, (file) => file.setIxml(null)),
          await edited([FIRST, IXML_LATIN1], (file) => file.setIxml(null)),
          await edited(blocks, (file) => file.setBextData(null)),
        ]).toStrictEqual([
          listed([
            ...without(blocks, IXML, IXML_LATIN1),
            [APPLICATION, chunk("iXML", latin1("<B/>"))],
          ]),
          listed(without(blocks, IXML, IXML_LATIN1)),
          listed([FIRST]),
          listed(without(blocks, BEXT, BEXT_2)),
        ]);
      });
    });
  }
}

afterAll(() => setBufferMode(false));

for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] clearTags() of a FLAC`, () => {
    const cleared = async (blocks: readonly Block[]) => {
      setBufferMode(backend === "emscripten");
      const { blocks: own, audio } = parse(await readFile(FIXTURE_PATH.flac));
      const source = build([own[0], ...blocks], audio);
      const saved = parse(await clearTags(new Uint8Array(source)));
      expect(saved.audio.equals(audio)).toBe(true);
      return listed(saved.blocks);
    };
    const EMPTY: Block = [COMMENT, comment()];
    const EMPTY_IXML: Block = [APPLICATION, latin1("iXML")];
    const EMPTY_BEXT: Block = [APPLICATION, latin1("bext")];

    it("takes text, pictures and broadcast data that no read shows", async () => {
      const mask = "WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x0003";
      const main: Block = [COMMENT, comment("TITLE=T", mask)];
      expect([
        await cleared([FIRST, SECOND, ...OTHERS, SECOND, TOO_LONG]),
        await cleared([main, SECOND]),
        await cleared([EMPTY, SECOND]),
        await cleared([EMPTY, IXML_LATIN1]),
        await cleared([EMPTY, EMPTY_IXML, IXML]),
        await cleared([EMPTY, EMPTY_BEXT, BEXT]),
      ]).toStrictEqual([
        listed([EMPTY, ...OTHERS]),
        listed([[COMMENT, comment(mask)]]),
        ...Array<string[]>(4).fill(listed([EMPTY])),
      ]);
    });
  });
}

/** `block` with 16 MB more in the number at `at`. */
function larger([type, data]: Block, at: number, times = 1): Block {
  const wrong = Buffer.from(data);
  wrong.writeUInt32BE(data.readUInt32BE(at) + times * 0x1000000, at);
  return [type, wrong];
}

/** What a block takes in a file. */
const sizeOf = (...blocks: Block[]) =>
  blocks.reduce((sum, [, data]) => sum + 4 + data.length, 0);

/** `blocks` and one more, which take `size` bytes. */
const filled = (size: number, ...blocks: Block[]): Block[] => [
  ...blocks,
  [APPLICATION, Buffer.alloc(size - sizeOf(...blocks) - 4)],
];

/** Where a picture without a description states the length of its MIME type and so on. */
const [MIME, DESCRIPTION, IMAGE] = [4, 17, 37];

/**
 * A picture block of `size` bytes. Its header has only the last 24 bits of its size, as ffmpeg
 * wrote it once. What stands where the block seems to end looks like a last block.
 */
function largeCover(size: number, color = "\x55"): Block {
  const length = size - picture(3, latin1(""), "").length;
  const cover = Buffer.concat([
    picture(3, latin1(""), "", length),
    Buffer.alloc(length, color, "latin1"),
  ]);
  const seeming = size & 0xffffff;
  if (seeming > 100) cover.writeUInt32BE(0x81000010, seeming);
  return [PICTURE, cover];
}

const brief = (blocks: readonly Block[]) =>
  blocks
    .filter(([type]) => type !== 0 && type !== PADDING)
    .map(
      ([type, data]) =>
        `${type} ${data.length} ${createHash("sha1").update(data).digest("hex")}`,
    )
    .sort();

// TagLib took what stands inside the image for the next blocks, so an edit split the image, and
// no program found the audio behind it. A save must not depend on a guess, so where one wrong
// number leaves the size uncertain, it is refused.
describe("a FLAC with a picture whose size is not the one in its header", () => {
  const COVER = largeCover(0x1000400);
  const OTHER = largeCover(0x2100400, "\0");
  const DARK = largeCover(0x1000404, "\x00\x00\x02");
  const WRONG = larger([PICTURE, picture(3, latin1(""), "front image")], IMAGE);
  const EMPTY: Block = [PICTURE, picture(3, latin1(""), "")];
  const TWIN: Block = [PICTURE, picture(3, latin1(""), "x".repeat(3000))];
  const padding: Block = [PADDING, Buffer.alloc(100)];
  const large = [COVER, OTHER, DARK, largeCover(0x2000000)].map(
    ([, data]) => data,
  );

  // "as the last block" is a baseline: there TagLib left the two parts of the image together.
  const kept: [string, Block[]][] = [
    ["a large one as the last block", [FIRST, COVER]],
    ["a large one in front of others", [FIRST, COVER, BACK, padding]],
    ["a large one in front of the text", [COVER, padding, FIRST]],
    ["a large one of just 32 MB", [FIRST, largeCover(0x2000000), BACK]],
    ["two large ones", [FIRST, COVER, OTHER, IXML]],
    ["a dark one", [FIRST, DARK, BACK]],
  ];
  // Each has one wrong length. Behind the first ones are other blocks where that leads.
  const unclear: [string, Block[]][] = [
    ["ends where a block does", [WRONG, ...filled(0x1000000, FIRST), BACK]],
    [
      "ends inside padding",
      [
        WRONG,
        FIRST,
        [APPLICATION, Buffer.alloc(1000)],
        [PADDING, Buffer.alloc(0x1000000 - sizeOf(FIRST) - 1004 - 4 + 400)],
        BACK,
      ],
    ],
    [
      "is that of a MIME type",
      [larger(EMPTY, MIME), ...filled(0x1000000, FIRST), BACK],
    ],
    [
      "is that of a description",
      [larger(EMPTY, DESCRIPTION), ...filled(0x1000000, FIRST), BACK],
    ],
    [
      "is that of a MIME type, with the same picture there",
      [
        larger(TWIN, MIME),
        ...filled(0x1000000 - sizeOf(TWIN), FIRST),
        TWIN,
        BACK,
      ],
    ],
    [
      "takes in a large one",
      [larger(WRONG, IMAGE), ...filled(0x2000000, FIRST, COVER), BACK],
    ],
    ["is behind the text", [FIRST, WRONG]],
    ["is in front of the text", [WRONG, FIRST]],
    ["is beside a large one", [WRONG, FIRST, COVER, BACK]],
    ["is that of a large one", [FIRST, larger(COVER, IMAGE), BACK]],
    [
      "is that of a large one, by 4 bytes",
      [FIRST, larger(COVER, IMAGE, 4 / 0x1000000), BACK],
    ],
  ];

  /** The file with `more` bytes of zeros behind its audio, and `inFront` of it. */
  const source = async (
    blocks: readonly Block[],
    more = 0x1100000,
    inFront = Buffer.alloc(0),
    from = 0,
  ) => {
    const { blocks: own, audio } = parse(await readFile(FIXTURE_PATH.flac));
    const long = Buffer.concat([
      inFront,
      audio.subarray(from),
      Buffer.alloc(more),
    ]);
    return { audio: long, file: build([own[0], ...blocks], long) };
  };
  /** Where the second frame stands in the audio. */
  const SECOND_FRAME = 4876;
  /**
   * A large one with a wrong length, in front of BACK: the headers lead through its image to
   * `place` in the audio.
   */
  const leadingTo = (place: number): Block => {
    const [, cover] = larger(COVER, IMAGE, 4 / 0x1000000);
    const next = (cover.length & 0xffffff) + 4 + 0xfffff0;
    cover.writeUInt32BE(0x02fffff0, cover.length & 0xffffff);
    cover.writeUInt32BE(
      0x81000000 + cover.length - next - 4 + sizeOf(BACK) + place,
      next,
    );
    return [PICTURE, cover];
  };
  /** Audio starts at both of the ends that the lengths in the last block give. */
  const twoStarts = async (blocks: readonly Block[]) => {
    const { audio, file } = await source(blocks, 0x2100000);
    audio.copy(file, file.length - audio.length + 0x1000000, 0, 1000);
    return file;
  };

  it("has a checksum of the whole file, or of the audio if no other size fits", async () => {
    const small = await source([FIRST, WRONG, BACK], 0);
    expect([
      walkFlac((await source([FIRST, COVER, BACK])).file).kind,
      walkFlac((await source([FIRST, WRONG, BACK])).file).kind,
      walkFlac(small.file).ranges,
    ]).toStrictEqual([
      "fallback",
      "fallback",
      [
        {
          offset: small.file.length - small.audio.length,
          length: small.audio.length,
        },
      ],
    ]);
  });

  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (data: Uint8Array | string, partial = false) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(data, {
        partial,
      });

    const expectRefusal = async (data: Buffer) => {
      using file = await open(data);
      expect(file.tag().title).toBe("Old");
      file.removePictures();
      expect(() => file.save()).toThrow(
        expect.objectContaining({ code: "SAVE_REFUSED" }),
      );
      expect(Buffer.from(file.getFileBuffer()).equals(data)).toBe(true);
    };

    it.each(kept)(`[${backend}] %s: an edit keeps it`, async (_, blocks) => {
      const { audio, file: data } = await source(blocks);
      using file = await open(data);
      const read = [file.tag().title, file.tag().artist];
      file.tag().setTitle("New");
      file.save();
      file.tag().setTitle("Newer");
      file.save();
      const saved = parse(file.getFileBuffer(), large);
      file.removePictures();
      file.save();
      const removed = parse(file.getFileBuffer());
      const text: Block = [COMMENT, comment("ARTIST=A", "TITLE=Newer")];
      expect({
        read,
        saved: brief(saved.blocks),
        audio: saved.audio.equals(audio),
        removed: brief(removed.blocks),
        audioThen: removed.audio.equals(audio),
      }).toStrictEqual({
        read: ["Old", "A"],
        saved: brief([text, ...without(blocks, FIRST)]),
        audio: true,
        removed: brief([
          text,
          ...without(blocks, FIRST).filter(([type]) => type !== PICTURE),
        ]),
        audioThen: true,
      });
    });

    it.each(unclear)(
      `[${backend}] is not saved where a wrong length %s`,
      async (_, blocks) => expectRefusal((await source(blocks)).file),
    );

    it(`[${backend}] is not saved where the audio has two possible starts`, async () =>
      expectRefusal(await twoStarts([FIRST, larger(COVER, IMAGE)])));

    // The headers lead through the image to another frame, here a copy of the first.
    it(`[${backend}] is not saved where the first frame is damaged`, async () => {
      const cover = Buffer.from(COVER[1]);
      const { audio } = await source([], 0);
      audio.copy(cover, (cover.length & 0xffffff) + 4 + 16, 0, 1000);
      const { file } = await source([FIRST, [PICTURE, cover], BACK]);
      file[file.length - audio.length - 0x1100000] = 0;
      await expectRefusal(file);
    });

    it(`[${backend}] is not saved where no blocks lead to a frame`, async () => {
      const wrong = larger(COVER, IMAGE, 4 / 0x1000000);
      const { audio, file } = await source([FIRST, wrong, BACK]);
      file[file.length - audio.length] = 0;
      await expectRefusal(file);
    });

    it(`[${backend}] is not saved where the headers lead past the first frame`, async () => {
      const { audio } = await source([], 0);
      const later = audio.length + 1000;
      const { file } = await source([FIRST, leadingTo(later), BACK]);
      audio.copy(file, file.length - audio.length - 0x1100000 + later, 0, 1000);
      await expectRefusal(file);
    });

    it(`[${backend}] is not saved where the headers lead to the second frame, and none stands behind the blocks`, async () => {
      const junk = Buffer.alloc(10);
      const { file } = await source(
        [FIRST, leadingTo(junk.length + SECOND_FRAME), BACK],
        0x1100000,
        junk,
      );
      await expectRefusal(file);
    });

    // Each picture could be 16 MB larger, and end there in front of the same later frame.
    it(`[${backend}] a file where hundreds of ways lead to one frame is refused at once`, async () => {
      const small: Block = [PICTURE, Buffer.alloc(12)];
      const { audio } = await source([], 0, undefined, SECOND_FRAME);
      const { file } = await source(
        [...Array<Block>(400).fill(small), FIRST],
        0x1100000,
        Buffer.alloc(10),
      );
      const frame = file.length - audio.length;
      audio.copy(file, frame);
      for (let i = 1; i <= 400; i++) {
        const end = 4 + 38 + i * 16 + 0x1000000;
        file.writeUInt32BE(0x81000000 + frame - end - 4, end);
      }
      await expectRefusal(file);
    }, 5000);

    // As `ffmpeg -c copy` writes it: the first frame keeps its number.
    it.each([
      ["a large", COVER],
      ["an ordinary", FRONT],
    ])(
      `[${backend}] a file cut out of another with %s one is saved`,
      async (_, cover) => {
        const { audio, file: data } = await source(
          [FIRST, cover, BACK],
          0x1100000,
          Buffer.alloc(0),
          SECOND_FRAME,
        );
        expect(audio[4]).toBe(1);
        using file = await open(data);
        expect(file.tag().title).toBe("Old");
        file.tag().setTitle("New");
        file.save();
        const saved = parse(file.getFileBuffer(), large);
        expect(saved.audio.equals(audio)).toBe(true);
      },
    );

    it(`[${backend}] with a wrong length is saved where no other size fits`, async () => {
      const { audio, file: data } = await source([WRONG, FIRST], 0);
      using file = await open(data);
      file.tag().setTitle("New");
      file.save();
      const saved = parse(file.getFileBuffer());
      expect([brief(saved.blocks), saved.audio.equals(audio)]).toStrictEqual([
        brief([[COMMENT, comment("ARTIST=A", "TITLE=New")], WRONG]),
        true,
      ]);
    });

    // The length of the image, read as a header, takes in just the image.
    it(`[${backend}] is not saved where the headers lead to the audio by chance`, async () =>
      expectRefusal(
        (await source([FIRST, largeCover(0xfffffc + 41), BACK])).file,
      ));

    it(`[${backend}] is saved by path, and read in part`, async () => {
      const { audio, file: data } = await source([COVER, FIRST, padding]);
      const dir = await mkdtemp(join(tmpdir(), "taglib-flac-"));
      try {
        const path = join(dir, "test.flac");
        await writeFile(path, data);
        using part = await open(path, true);
        using file = await open(path);
        file.tag().setTitle("New");
        await file.saveToFile();
        const saved = parse(await readFile(path), large);
        expect([
          part.tag().title,
          brief(saved.blocks),
          saved.audio.equals(audio),
        ]).toStrictEqual([
          "Old",
          brief([[COMMENT, comment("ARTIST=A", "TITLE=New")], COVER]),
          true,
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
