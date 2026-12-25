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

      // Other programs read a picture by its stated length, and so find the next block.
      it("ends a picture block with its picture, or leaves it as the last", async () => {
        const after = (last: Block) =>
          blocksAfter([FIRST, last, FRONT], (file) =>
            file.tag().setTitle("New"),
          ).then((blocks) => blocks.slice(2));
        const longer = picture(4, latin1("R\xfcckseite"), "back and more", 4);
        const [cutOff, ended] = [
          await after(TOO_LONG),
          await after([PICTURE, longer]),
        ];
        expect(cutOff).toStrictEqual([
          FRONT,
          [PADDING, expect.anything()],
          TOO_LONG,
        ]);
        expect(ended).toStrictEqual([
          BACK,
          FRONT,
          [PADDING, expect.anything()],
        ]);
      });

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

/**
 * A picture block with more than 16 MB. Its header has only the last 24 bits of its size, as
 * ffmpeg wrote it once. What stands where the block seems to end looks like a last block.
 */
function largeCover(megabytes: number, more = 1000): Buffer {
  const length =
    megabytes * 0x100000 + more - picture(3, latin1("large"), "").length;
  const cover = Buffer.concat([
    picture(3, latin1("large"), "", length),
    Buffer.alloc(length, 0x55),
  ]);
  const seeming = cover.length & 0xffffff;
  cover.writeUInt32BE(0x81000010, seeming);
  return cover;
}

// TagLib took what stands inside the image for the next blocks, so an edit split the image, and
// no program found the audio behind it. "as the last block" is a baseline for the edit: there
// TagLib left the two parts next to each other.
describe("a FLAC with a cover of more than 16 MB", () => {
  const COVER = largeCover(16);
  /** The size in the header ends inside the picture's own lengths, and the length of the image
   *  read as a header there takes in just the image. */
  const [SHORT, SHORTER] = [0xfffffc, 0xfffff8].map((length) =>
    Buffer.concat([
      picture(3, latin1(""), "", length),
      Buffer.alloc(length, 0x55),
    ]),
  );
  const COVERS = [COVER, largeCover(33), largeCover(32, 0), SHORT, SHORTER];
  const brief = (blocks: readonly Block[]) =>
    blocks
      .filter(([type]) => type !== 0 && type !== PADDING)
      .map(
        ([type, data]) =>
          `${type} ${data.length} ${createHash("sha1").update(data).digest("hex")}`,
      )
      .sort();
  const padding: Block = [PADDING, Buffer.alloc(100)];
  const layouts: [string, Block[]][] = [
    ["as the last block", [FIRST, [PICTURE, COVER]]],
    ["in front of others", [FIRST, [PICTURE, COVER], BACK, padding]],
    ["in front of the text", [[PICTURE, COVER], padding, FIRST]],
    ["of just 32 MB", [FIRST, [PICTURE, largeCover(32, 0)], BACK]],
    ["of 16 MB less 4 bytes", [FIRST, [PICTURE, SHORT], BACK]],
    ["of 16 MB less 8 bytes", [FIRST, [PICTURE, SHORTER], BACK]],
    ["of 16 MB less 8 bytes, as the last", [FIRST, [PICTURE, SHORTER]]],
    [
      "and another",
      [FIRST, ...COVERS.slice(0, 2).map((c): Block => [PICTURE, c]), IXML],
    ],
  ];
  const source = async (blocks: readonly Block[]) => {
    const { blocks: own, audio } = parse(await readFile(FIXTURE_PATH.flac));
    return { audio, file: build([own[0], ...blocks], audio) };
  };

  it.each(layouts)("%s: its audio is found", async (_, blocks) => {
    const { audio, file } = await source(blocks);
    expect(walkFlac(file)).toMatchObject({
      ranges: [{ offset: file.length - audio.length, length: audio.length }],
    });
  });

  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (data: Uint8Array | string, partial = false) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(data, {
        partial,
      });

    it.each(layouts)(`[${backend}] %s: an edit keeps it`, async (_, blocks) => {
      const { audio, file: data } = await source(blocks);
      using file = await open(data);
      const read = [file.tag().title, file.tag().artist];
      file.tag().setTitle("New");
      file.save();
      file.tag().setTitle("Newer");
      file.save();
      const saved = parse(file.getFileBuffer(), COVERS);
      using again = await open(file.getFileBuffer());
      expect({
        read,
        title: again.tag().title,
        blocks: brief(saved.blocks),
        audio: saved.audio.equals(audio),
      }).toStrictEqual({
        read: ["Old", "A"],
        title: "Newer",
        blocks: brief([
          [COMMENT, comment("ARTIST=A", "TITLE=Newer")],
          ...without(blocks, FIRST),
        ]),
        audio: true,
      });
    });

    it(`[${backend}] goes with removePictures()`, async () => {
      const { audio, file: data } = await source([
        FIRST,
        [PICTURE, COVER],
        BACK,
      ]);
      using file = await open(data);
      file.removePictures();
      file.save();
      const saved = parse(file.getFileBuffer());
      expect([
        saved.blocks.filter(([type]) => type === PICTURE),
        saved.audio.equals(audio),
      ]).toStrictEqual([[], true]);
    });

    it(`[${backend}] is saved by path, and read in part`, async () => {
      const { audio, file: data } = await source([
        [PICTURE, COVER],
        FIRST,
        padding,
      ]);
      const dir = await mkdtemp(join(tmpdir(), "taglib-flac-"));
      try {
        const path = join(dir, "test.flac");
        await writeFile(path, data);
        using part = await open(path, true);
        using file = await open(path);
        file.tag().setTitle("New");
        await file.saveToFile();
        const saved = parse(await readFile(path), COVERS);
        expect([
          part.tag().title,
          brief(saved.blocks),
          saved.audio.equals(audio),
        ]).toStrictEqual([
          "Old",
          brief([
            [COMMENT, comment("ARTIST=A", "TITLE=New")],
            [PICTURE, COVER],
          ]),
          true,
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

// One wrong bit adds 16 MB to the length that a picture states, which then has the same last 24
// bits as the size in the header. Going by the picture took 16 MB of the audio for its image.
describe("a FLAC with a wrong length in a cover", () => {
  const WRONG: Block = [
    PICTURE,
    picture(3, latin1("front"), "front image", 11 + 0x1000000),
  ];
  const layouts: [string, Block[]][] = [
    ["as the last block", [FIRST, WRONG]],
    ["in front of the text", [WRONG, FIRST]],
  ];
  /** A file whose audio is long enough for the wrong length, or not. */
  const source = async (blocks: readonly Block[], isLong = true) => {
    const { blocks: own, audio } = parse(await readFile(FIXTURE_PATH.flac));
    const long = Buffer.concat([audio, Buffer.alloc(isLong ? 0x1100000 : 0)]);
    return { audio: long, file: build([own[0], ...blocks], long) };
  };
  /** As before, but audio starts at both of the ends that the lengths give. */
  const unclear = async () => {
    const { audio, file } = await source([FIRST, WRONG]);
    audio.copy(file, file.length - audio.length + 0x1000000, 0, 1000);
    return file;
  };

  it.each(layouts)("%s: its audio is found", async (_, blocks) => {
    for (const isLong of [true, false]) {
      const { audio, file } = await source(blocks, isLong);
      expect(walkFlac(file)).toMatchObject({
        ranges: [{ offset: file.length - audio.length, length: audio.length }],
      });
    }
  });

  it("has no known start of the audio where two are possible", async () => {
    expect(walkFlac(await unclear())).toMatchObject({ kind: "fallback" });
  });

  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (data: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(data);

    it.each(layouts)(`[${backend}] %s: an edit keeps it`, async (_, blocks) => {
      const { audio, file: data } = await source(blocks);
      using file = await open(data);
      const read = file.tag().title;
      file.tag().setTitle("New");
      file.save();
      const saved = parse(file.getFileBuffer());
      file.removePictures();
      file.save();
      const removed = parse(file.getFileBuffer());
      expect([
        read,
        listed(saved.blocks),
        saved.audio.equals(audio),
        listed(removed.blocks),
        removed.audio.equals(audio),
      ]).toStrictEqual([
        "Old",
        listed([[COMMENT, comment("ARTIST=A", "TITLE=New")], WRONG]),
        true,
        listed([[COMMENT, comment("ARTIST=A", "TITLE=New")]]),
        true,
      ]);
    });

    it(`[${backend}] is not saved where the audio has two possible starts`, async () => {
      const data = await unclear();
      using file = await open(data);
      expect(file.tag().title).toBe("Old");
      file.removePictures();
      expect(() => file.save()).toThrow(
        expect.objectContaining({ code: "SAVE_REFUSED" }),
      );
      expect(Buffer.from(file.getFileBuffer()).equals(data)).toBe(true);
    });
  }
});
