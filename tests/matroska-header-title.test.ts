/**
 * The title in the header of a Matroska file (Segment > Info > Title). FFmpeg and mkvmerge write
 * the title of a file there, and not to its tags.
 *
 * header-title-ffmpeg.mka is from FFmpeg 9.1 (-metadata title="Old Title" -metadata artist=Ann
 * -metadata comment=...), and
 * header-title-mkvmerge.mka is that file after mkvmerge 104, which added two chapters and a cover.
 * header-title-mkvpropedit.mka is that one after mkvpropedit 104 set its title: the empty space is
 * behind the header now, and not in front of it. None has a title in its tags.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { clearTags, readTags } from "../src/simple/index.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";

const FOLDER = "tests/test-files/matroska";
const FILES = {
  FFmpeg: await readFile(`${FOLDER}/header-title-ffmpeg.mka`),
  mkvmerge: await readFile(`${FOLDER}/header-title-mkvmerge.mka`),
  mkvpropedit: await readFile(`${FOLDER}/header-title-mkvpropedit.mka`),
};
const recording = await readFile(`${FOLDER}/live-chrome.webm`);
const mediabunny = await readFile(`${FOLDER}/live-mediabunny.webm`);

const SEGMENT = "18538067";
const SEEK_HEAD = "114d9b74";
const INFO = "1549a966";
const CLUSTER = "1f43b675";
const CUES = "1c53bb6b";
const TAGS = "1254c367";
const CHAPTERS = "1043a770";
const ATTACHMENTS = "1941a469";
const TRACKS = "1654ae6b";
const PARTS = [
  SEEK_HEAD,
  INFO,
  CLUSTER,
  CUES,
  TAGS,
  CHAPTERS,
  ATTACHMENTS,
  TRACKS,
];
const VOID = "ec";
const TITLE = "7ba9";

interface Element {
  id: string;
  start: number;
  body: Buffer;
}

/** The element at \a at of \a bytes, and where it ends; nothing where it states no size. */
function elementAt(bytes: Buffer, at: number) {
  const idWidth = Math.clz32(bytes[at]) - 23;
  const from = at + idWidth;
  const width = Math.clz32(bytes[from]) - 23;
  const body = from + width;
  const stated = BigInt(`0x${bytes.toString("hex", from, body)}`);
  const unknown = (1n << BigInt(7 * width)) - 1n;
  const size = stated & unknown;
  return {
    id: bytes.toString("hex", at, from),
    body,
    end: size === unknown ? undefined : body + Number(size),
  };
}

/** The elements in \a bytes. A live cluster states no size, and ends at the next part. */
function elementsOf(bytes: Buffer): Element[] {
  const found: Element[] = [];
  for (let at = 0; at < bytes.length;) {
    const { id, body, end: stated } = elementAt(bytes, at);
    let end = stated ?? (id === CLUSTER ? body : bytes.length);
    while (stated === undefined && end < bytes.length) {
      const next = elementAt(bytes, end);
      if (PARTS.includes(next.id)) break;
      end = next.end!;
    }
    expect(end).toBeLessThanOrEqual(bytes.length);
    found.push({ id, start: at, body: bytes.subarray(body, end) });
    at = end;
  }
  return found;
}
const inside = (parts: Element[], id: string) =>
  parts
    .filter((each) => each.id === id)
    .flatMap(({ body }) => elementsOf(body));
/** The first part with \a id of the segment in \a bytes, and where it starts in them. */
function elementAtPart(bytes: Buffer, id: string) {
  const { body } = elementsOf(bytes).find((each) => each.id === SEGMENT)!;
  const part = elementsOf(body).find((each) => each.id === id)!;
  return { ...part, start: part.start + bytes.length - body.length };
}
const numberIn = (body: Buffer) => Number(`0x${body.toString("hex")}`);

/** What other programs find in \a bytes, without TagLib. */
function structureOf(bytes: Uint8Array) {
  const segment = elementsOf(Buffer.from(bytes)).find(
    ({ id }) => id === SEGMENT,
  )!;
  const parts = elementsOf(segment.body);
  const idAt = (position: number) =>
    parts.find(({ start }) => start === position)?.id;
  for (const seek of inside(parts, SEEK_HEAD).filter(
    ({ id }) => id === "4dbb",
  )) {
    const [id, position] = elementsOf(seek.body);
    expect(idAt(numberIn(position.body))).toBe(id.body.toString("hex"));
  }
  const cues = inside(inside(inside(parts, CUES), "bb"), "b7").filter(
    ({ id }) => id === "f1",
  );
  expect(cues.length > 0).toBe(parts.some(({ id }) => id === CUES));
  for (const { body } of cues) expect(idAt(numberIn(body))).toBe(CLUSTER);
  const info = inside(parts, INFO);
  return {
    titles: info
      .filter(({ id }) => id === TITLE)
      .map(({ body }) => body.toString()),
    /** All else in the header. A checksum would be wrong after an edit. */
    info: info
      .filter(({ id }) => ![TITLE, VOID, "bf"].includes(id))
      .map(({ id, body }) => id + body.toString("hex")),
    tags: parts.filter(({ id }) => id === TAGS).map(({ body }) => body),
    /** The audio, and the other parts that an edit of the text leaves as they are. */
    others: parts
      .filter(({ id }) => [CLUSTER, TRACKS, CHAPTERS, ATTACHMENTS].includes(id))
      .map(({ id, body }) => id + body.toString("hex")),
    audioAt: parts.find(({ id }) => id === CLUSTER)!.start,
    checksums: [SEEK_HEAD, INFO].flatMap((part) =>
      inside(parts, part).filter(({ id }) => id === "bf"),
    ).length,
  };
}

/** A Title element. */
const titleElement = (text: string) =>
  Buffer.concat([
    Buffer.from(TITLE, "hex"),
    Buffer.of(0x80 | Buffer.byteLength(text)),
    Buffer.from(text),
  ]);
/** A recording by Chrome, which has no index, with \a title in its header. */
function recordingWith(title: string) {
  const at = recording.indexOf(INFO, 0, "hex");
  const size = at + 4;
  expect(recording[size] & 0x80).toBe(0x80);
  const end = size + 1 + (recording[size] & 0x7f);
  const added = titleElement(title);
  return Buffer.concat([
    recording.subarray(0, size),
    Buffer.of(recording[size] + added.length),
    recording.subarray(size + 1, end),
    added,
    recording.subarray(end),
  ]);
}

/** The file by FFmpeg with another \a segment, whose size takes \a width bytes. */
function ffmpegWith(segment: Uint8Array, width = 8) {
  const start = FILES.FFmpeg.indexOf(SEGMENT, 0, "hex") + 4;
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(segment.length) | (1n << BigInt(7 * width)));
  return Buffer.concat([
    FILES.FFmpeg.subarray(0, start),
    size.subarray(8 - width),
    segment,
  ]);
}
const ffmpegSegment = elementsOf(FILES.FFmpeg).find(
  ({ id }) => id === SEGMENT,
)!.body;

describe("the title in the header of a Matroska file", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (bytes: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(
        Uint8Array.from(bytes),
      );
    const propertiesOf = async (bytes: Uint8Array) => {
      using file = await open(bytes);
      return file.properties();
    };
    const edited = async (
      bytes: Uint8Array,
      edit: (file: AudioFile) => unknown,
    ) => {
      using file = await open(bytes);
      edit(file);
      expect(file.save()).toBe(true);
      const after = file.getFileBuffer().slice();
      const { others, info } = structureOf(bytes);
      expect(structureOf(after)).toMatchObject({ others, info });
      expect(await propertiesOf(after)).toStrictEqual(file.properties());
      return after;
    };

    /** A damaged file after an edit of the title, with those in all headers at which one starts. */
    const savedWith = async (bytes: Uint8Array, title: string) => {
      using file = await open(bytes);
      expect(file.tag().title).toBe("Old Title");
      file.setProperty("title", title);
      expect(file.save()).toBe(true);
      const after = Buffer.from(file.getFileBuffer());
      expect(await propertiesOf(after)).toMatchObject({ title: [title] });
      const at = after.lastIndexOf(
        INFO,
        after.indexOf(TRACKS, 200, "hex"),
        "hex",
      );
      const titles = elementsOf(
        elementsOf(after.subarray(at, elementAt(after, at).end))[0].body,
      )
        .filter(({ id }) => id === TITLE)
        .map(({ body }) => body.toString());
      return { bytes: after, titles };
    };

    for (const [program, source] of Object.entries(FILES)) {
      it(`[${backend}] ${program}: is shown`, async () => {
        using file = await open(source);
        expect(file.tag().title).toBe("Old Title");
        expect(file.getProperty("title")).toStrictEqual(["Old Title"]);
        expect(file.properties()).toMatchObject({
          title: ["Old Title"],
          artist: ["Ann"],
        });
      });

      it(`[${backend}] ${program}: is changed with the title, whatever its length`, async () => {
        // Lengths around those where a size takes another byte, or the empty space is used up.
        const lengths = [
          ...Array.from({ length: 140 }, (_, at) => at + 1),
          250,
          251,
          252,
          253,
          254,
          255,
          256,
          400,
          ...Array.from({ length: 30 }, (_, at) => at + 4010),
          20_000,
        ];
        for (const length of lengths) {
          const title = "n".repeat(length);
          const after = await edited(source, (file) => {
            file.setProperty("title", title);
          });
          expect(structureOf(after).titles).toStrictEqual([title]);
          expect(structureOf(after).checksums).toBe(0);
          expect(await propertiesOf(after)).toMatchObject({
            title: [title],
            artist: ["Ann"],
          });
        }
      }, 120_000);

      it(`[${backend}] ${program}: can be changed again and again`, async () => {
        let bytes: Uint8Array = source;
        for (const title of [
          "x".repeat(90),
          "é",
          "y".repeat(5000),
          "Ω 😀",
          "z",
        ]) {
          bytes = await edited(bytes, (file) => {
            file.setProperty("title", title);
          });
          expect(structureOf(bytes).titles).toStrictEqual([title]);
        }
      });

      it(`[${backend}] ${program}: goes when the title is removed`, async () => {
        const removals: ((file: AudioFile) => unknown)[] = [
          (file) => file.setProperty("title", ""),
          (file) => file.setProperties({ title: [] }),
          (file) => file.tag().setTitle(""),
        ];
        for (const remove of removals) {
          const after = await edited(source, (file) => {
            remove(file);
            expect(file.tag().title).toBe("");
          });
          expect(structureOf(after).titles).toStrictEqual([]);
          expect(await propertiesOf(after)).not.toHaveProperty("title");
        }
      });

      it(`[${backend}] ${program}: stays as it is with another edit, and is not copied`, async () => {
        const after = await edited(source, (file) => {
          file.setProperty("album", "Hits");
        });
        expect(structureOf(after).titles).toStrictEqual(["Old Title"]);
        const tags = Buffer.concat(structureOf(after).tags);
        expect(tags.includes("Hits")).toBe(true);
        expect(tags.includes("Old Title")).toBe(false);
      });

      it(`[${backend}] ${program}: a save of what was read changes nothing`, async () => {
        using file = await open(source);
        file.setProperties(file.properties());
        expect(file.save()).toBe(true);
        expect(Buffer.from(file.getFileBuffer()).equals(source)).toBe(true);
      });
    }

    it(`[${backend}] moves no audio where the header has room`, async () => {
      for (const source of [FILES.mkvmerge, FILES.mkvpropedit]) {
        const after = await edited(source, (file) => {
          file.setProperty("title", "n".repeat(3000));
        });
        expect(structureOf(after).titles).toStrictEqual(["n".repeat(3000)]);
        expect(structureOf(after).audioAt).toBe(structureOf(source).audioAt);
      }
    });

    it(`[${backend}] a title in the tags is the one that is shown, and an edit changes both`, async () => {
      const both = Buffer.from(
        await edited(FILES.mkvmerge, (file) => {
          file.setProperty("title", "In Tags 1");
        }),
      );
      // The header comes first.
      both.write("In Header", both.indexOf("In Tags 1"));
      expect(await propertiesOf(both)).toMatchObject({ title: ["In Tags 1"] });

      const other = await edited(both, (file) => {
        file.setProperty("artist", "Bob");
      });
      expect(structureOf(other).titles).toStrictEqual(["In Header"]);

      const after = await edited(both, (file) => {
        file.setProperty("title", "New");
      });
      expect(structureOf(after).titles).toStrictEqual(["New"]);
      expect(Buffer.from(after).includes("In Tags 1")).toBe(false);

      const removed = await edited(both, (file) => {
        file.setProperty("title", "");
      });
      expect(structureOf(removed).titles).toStrictEqual([]);
      expect(await propertiesOf(removed)).not.toHaveProperty("title");
    });

    // Constructed: a header can be there more than once, but no program is known to write that.
    it(`[${backend}] is changed in each of several headers`, async () => {
      const from = FILES.FFmpeg.indexOf(INFO, 200, "hex");
      const end = elementAt(FILES.FFmpeg, from).end;
      const twice = ffmpegWith(
        Buffer.concat([ffmpegSegment, FILES.FFmpeg.subarray(from, end)]),
      );
      for (const title of ["New", "n".repeat(60), "n".repeat(300)]) {
        const after = await edited(twice, (file) => {
          file.setProperty("title", title);
        });
        expect(structureOf(after).titles).toStrictEqual([title, title]);
      }
    });

    it(`[${backend}] seeking stays right when only the header makes the size of the file wider`, async () => {
      // Two bytes state up to 16,382. The tags get the title first, and fit.
      const source = ffmpegWith(ffmpegSegment, 2);
      const after = await edited(source, (file) => {
        file.setProperty("title", "n".repeat(7000));
      });
      expect(structureOf(after).titles).toStrictEqual(["n".repeat(7000)]);
    });

    // Constructed: empty space that states a wrong size, and reaches over the part behind it.
    it(`[${backend}] writes over nothing but empty space`, async () => {
      const before = Buffer.from(FILES.mkvpropedit);
      const { start } = elementAtPart(before, VOID);
      const tracks = before.indexOf(TRACKS, start, "hex");
      // Its size takes eight bytes.
      expect(before[start + 1]).toBe(1);
      before.writeUInt16BE(before.readUInt16BE(start + 7) + 60, start + 7);
      const after = await savedWith(before, "n".repeat(3000));
      expect(after.titles).toStrictEqual(["n".repeat(3000)]);
      const description = before.subarray(tracks, tracks + 80);
      expect(after.bytes.includes(description)).toBe(true);
    });

    it(`[${backend}] finds the header by the index, as TagLib does`, async () => {
      const before = Buffer.from(FILES.FFmpeg);
      const { start } = elementAtPart(before, VOID);
      expect(before[start + 1]).toBe(1);
      // Empty space that seems to go on behind the end of the file hides what is there.
      before.writeUInt16BE(0xf600, start + 7);
      for (const title of ["New", "n".repeat(300)]) {
        expect((await savedWith(before, title)).titles).toStrictEqual([title]);
      }
    });

    it(`[${backend}] takes the first of several titles`, async () => {
      const after = await edited(FILES.FFmpeg, (file) => {
        file.setProperties({ title: ["One", "Two"], artist: ["Ann"] });
      });
      expect(structureOf(after).titles).toStrictEqual(["One"]);
      expect(await propertiesOf(after)).toMatchObject({
        title: ["One", "Two"],
      });
    });

    it(`[${backend}] a header without a title gains none`, async () => {
      for (const source of [recording, mediabunny]) {
        const after = await edited(source, (file) => {
          file.setProperty("title", "New");
        });
        expect(structureOf(after).titles).toStrictEqual([]);
      }
    });

    it(`[${backend}] is changed in a file without an index and without room`, async () => {
      const source = recordingWith("Old Title");
      expect(await propertiesOf(source)).toMatchObject({
        title: ["Old Title"],
      });
      for (const title of ["New", "n".repeat(300)]) {
        const after = await edited(source, (file) => {
          file.setProperty("title", title);
        });
        expect(structureOf(after).titles).toStrictEqual([title]);
      }
      const artist = await edited(source, (file) => {
        file.setProperty("artist", "Ann");
      });
      expect(structureOf(artist).titles).toStrictEqual(["Old Title"]);
      expect(Buffer.concat(structureOf(artist).tags).includes("Old")).toBe(
        false,
      );
    });
  }

  it("is shown and cleared by the Simple API", async () => {
    for (const source of Object.values(FILES)) {
      const bytes = Uint8Array.from(source);
      expect(await readTags(bytes)).toMatchObject({ title: ["Old Title"] });
      const cleared = await clearTags(bytes);
      expect(structureOf(cleared).titles).toStrictEqual([]);
      expect(await readTags(cleared)).not.toHaveProperty("title");
    }
  });
});
