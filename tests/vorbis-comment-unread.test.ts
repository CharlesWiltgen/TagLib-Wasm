/**
 * @fileoverview Vorbis comment fields that TagLib does not read, or reads as something
 * else, stay in the file (src/capi/taglib_xiph_fields.h).
 */

import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { TagLib } from "../src/taglib.ts";
import type { TagLibError } from "../src/errors.ts";
import { cpuTime } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const PATHS = {
  flac: FIXTURE_PATH.flac,
  ogg: FIXTURE_PATH.ogg,
  opus: FIXTURE_PATH.opus,
  oga: "tests/test-files/oga/kiss-snippet-flac.oga",
  spx: "tests/test-files/speex/kiss-snippet.spx",
} as const;
type Format = keyof typeof PATHS;

const latin1 = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));
const utf8 = (text: string) => new Uint8Array(Buffer.from(text));
const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));

/** What tests write under a valid name of the same length, and what it becomes. */
const FIELDS: readonly (readonly [string, Uint8Array])[] = [
  ["AQB=tilde", utf8("A~B=tilde")],
  ["GRQQQQE=umlaut", utf8("GRößE=umlaut")],
  ["NOEQUALSQ=sign", utf8("NOEQUALSQ_sign")],
  ["METADATA_BLOCK_PICTURQ=!broken!", utf8("METADATA_BLOCK_PICTURE=!broken!")],
  ["PERFORMER=KQnstler", latin1("PERFORMER=K\xfcnstler")],
  ["ARTIST=AliceQBob", utf8("ARTIST=Alice\0Bob")],
];
/** The bytes of those in a file that was edited. */
const KEPT = [
  "A~B=tilde",
  "GRößE=umlaut",
  "=NOEQUALSQ_sign",
  "METADATA_BLOCK_PICTURE=!broken!",
  "PERFORMER=Künstler",
  "ARTIST=Alice",
  "ARTIST=Bob",
] as const;
const kept = (bytes: Uint8Array) =>
  KEPT.filter((field) => Buffer.from(bytes).includes(field));

const SHOWN = {
  "A~B": ["tilde"],
  GRößE: ["umlaut"],
  PERFORMER: ["Künstler"],
  artist: ["Alice", "Bob"],
};

function pick(file: AudioFile) {
  const shown = file.properties() as Record<string, string[] | undefined>;
  return {
    "A~B": shown["A~B"],
    GRößE: shown.GRößE,
    PERFORMER: shown.PERFORMER,
    artist: shown.artist,
  };
}

/** The FLAC fixture with `fields` as its comment. */
async function flacHolding(
  fields: readonly (string | Uint8Array)[],
  count = fields.length,
): Promise<Uint8Array> {
  const flac = Buffer.from(await readFile(FIXTURE_PATH.flac));
  const le = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    return bytes;
  };
  const body = Buffer.concat([
    le(1),
    utf8("v"),
    le(count),
    ...fields.flatMap((field) => {
      const entry = typeof field === "string" ? utf8(field) : field;
      return [le(entry.length), entry];
    }),
  ]);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(0x84000000 + body.length);
  // STREAMINFO ends at 42, and the comment is the last block of the fixture.
  const audio = 42 + 4 + (flac.readUInt32BE(42) & 0xffffff);
  return cat(flac.subarray(0, 42), header, body, flac.subarray(audio));
}

describe("a Vorbis comment field that TagLib does not read", () => {
  for (const backend of BACKENDS) {
    const edited = async (
      source: Uint8Array,
      edit: (file: AudioFile) => void,
    ) => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using file = await tl.open(source.slice());
      edit(file);
      file.save();
      const bytes = file.getFileBuffer();
      using again = await tl.open(bytes.slice());
      return { bytes, shown: pick(again), all: again.properties() };
    };

    for (const format of Object.keys(PATHS) as Format[]) {
      it(`[${backend}] ${format}: is shown, and stays through the edit of another`, async () => {
        const seed = await edited(
          new Uint8Array(await readFile(PATHS[format])),
          (file) =>
            file.setProperties(
              Object.fromEntries(
                FIELDS.map(([field]) => field.split("=") as [string, string]),
              ),
            ),
        );
        const source = Buffer.from(seed.bytes);
        for (const [from, to] of FIELDS) {
          const at = source.indexOf(from);
          expect(at, from).toBeGreaterThan(0);
          source.set(to, at);
        }

        const tl = await TagLib.initialize({ forceWasmType: backend });
        using opened = await tl.open(new Uint8Array(source));
        const before = opened.properties();
        const plain = await edited(source, () => {});
        const titled = await edited(source, (f) => f.tag().setTitle("New"));
        const twice = await edited(titled.bytes, (f) => f.tag().setAlbum("B"));

        expect({
          before: pick(opened),
          hidden: Object.keys(before).filter((key) => /^$|PICTURE/.test(key)),
          plain: Buffer.compare(plain.bytes, source),
          titled: [titled.shown, kept(titled.bytes), titled.all.title],
          twice: [twice.shown, kept(twice.bytes), twice.all.album],
          grows: Buffer.from(twice.bytes).includes("==NOEQUALSQ"),
        }).toStrictEqual({
          before: SHOWN,
          hidden: [],
          plain: 0,
          titled: [SHOWN, KEPT, ["New"]],
          twice: [SHOWN, KEPT, ["B"]],
          grows: false,
        });
      });
    }

    it(`[${backend}] can be removed, but takes no other value`, async () => {
      const source = await flacHolding(["TITLE=T", "GRößE=1", "A~B=2", "text"]);
      let refused: string[] = [];
      const { all, bytes } = await edited(source, (file) => {
        refused = file.setProperties({
          GRößE: "9",
          "A~B": [],
          title: "New",
        }).notStored;
      });
      expect({
        refused,
        all,
        text: Buffer.from(bytes).includes("=text"),
      }).toStrictEqual({
        refused: ["GRößE"],
        all: { title: ["New"], GRößE: ["1"] },
        text: true,
      });
    });

    it(`[${backend}] a comment that states more fields than it has`, async () => {
      for (const count of [5000, 0xfffffff0]) {
        const source = await flacHolding(["TITLE=T", "ARTIST=A"], count);
        const { all } = await edited(source, (f) => f.tag().setAlbum("New"));
        expect(all, `count ${count}`).toStrictEqual({
          title: ["T"],
          artist: ["A"],
          album: ["New"],
        });
      }
    });

    it(`[${backend}] keeps every value of a field, in order, when one is not UTF-8`, async () => {
      const source = await flacHolding([
        "TITLE=T",
        "PERFORMER=First",
        latin1("PERFORMER=K\xfcnstler"),
        "PERFORMER=Last",
        "ALBUM\0junk=B",
      ]);
      const { all } = await edited(source, (f) => f.tag().setTitle("New"));
      expect(all).toStrictEqual({
        title: ["New"],
        PERFORMER: ["First", "Künstler", "Last"],
        album: ["B"],
      });
    });

    it(`[${backend}] reads the file's own comment, not that of a FLAC in its ID3v2 tag`, async () => {
      const carried = await flacHolding(["TITLE=Carried", "C~D=carried"]);
      const size = (n: number) =>
        [n >> 21, n >> 14, n >> 7, n].map((b) => b & 127);
      const body = cat(utf8("\0a\0b\0c\0"), carried);
      const tag = cat(
        utf8("ID3"),
        new Uint8Array([4, 0, 0, ...size(body.length + 10)]),
        utf8("GEOB"),
        new Uint8Array([...size(body.length), 0, 0]),
        body,
      );
      const source = cat(tag, await flacHolding(["TITLE=T", "A~B=own"]));
      const { all } = await edited(source, (f) => f.tag().setTitle("New"));
      expect(all).toStrictEqual({ title: ["New"], "A~B": ["own"] });
    });

    it(`[${backend}] a damaged picture stays until pictures are removed or replaced`, async () => {
      const cover = {
        mimeType: "image/png",
        data: utf8("Cover"),
        type: "FrontCover",
      } as const;
      const source = await flacHolding([
        "TITLE=T",
        "METADATA_BLOCK_PICTURE=!broken1",
        "COVERART=!broken2",
      ]);
      const left = async (edit: (file: AudioFile) => void) => {
        const { bytes } = await edited(source, edit);
        return ["!broken1", "!broken2"].filter((mark) =>
          Buffer.from(bytes).includes(mark),
        );
      };
      expect({
        titled: await left((f) => f.tag().setTitle("New")),
        added: await left((f) => f.addPicture(cover)),
        removed: await left((f) => f.removePictures()),
        replaced: await left((f) => f.setPictures([cover])),
      }).toStrictEqual({
        titled: ["!broken1", "!broken2"],
        added: ["!broken1", "!broken2"],
        removed: [],
        replaced: [],
      });
    });

    it(`[${backend}] shows the pictures of a comment that states too many fields`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using seed = await tl.open(new Uint8Array(await readFile(PATHS.ogg)));
      seed.setPictures([
        { mimeType: "image/png", data: utf8("Cover"), type: "FrontCover" },
      ]);
      seed.save();
      const bytes = Buffer.from(seed.getFileBuffer());
      const vendor = bytes.indexOf("\u0003vorbis") + 7;
      const count = vendor + 4 + bytes.readUInt32LE(vendor);
      bytes.writeUInt32LE(9_999_999, count);
      using file = await tl.open(new Uint8Array(bytes));
      const shown = file.getPictures().map(({ data }) => data);
      file.removePictures();
      file.save();
      using saved = await tl.open(file.getFileBuffer());
      expect([shown, saved.getPictures()]).toStrictEqual([[utf8("Cover")], []]);
    });

    it(`[${backend}] an edit takes effect when ID3v2 can hold what the comment cannot`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const body = utf8("\u0003A~B\0old");
      const size = (n: number) => new Uint8Array([0, 0, 0, n]);
      const tag = cat(
        utf8("ID3\u0004\0\0"),
        size(body.length + 10),
        utf8("TXXX"),
        size(body.length),
        new Uint8Array(2),
        body,
      );
      using file = await tl.open(
        cat(tag, await flacHolding(["TITLE=T", "A~B=old"])),
      );
      expect([
        file.setProperties({ "A~B": "New" }),
        file.getProperty("A~B"),
      ]).toStrictEqual([{ notStored: [], leftOut: [] }, ["New"]]);
    });

    it(`[${backend}] opens a field of millions of NULs in a moment`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = await flacHolding([
        "TITLE=T",
        cat(utf8("A=x"), new Uint8Array(8_000_000), utf8("y")),
      ]);
      const start = cpuTime();
      using file = await tl.open(source);
      const shown = file.getProperty("A");
      expect(shown).toStrictEqual(["x", "y"]);
      // Some 60 ms; one list entry per NUL took seconds.
      expect(cpuTime() - start).toBeLessThan(1500);
    });

    it(`[${backend}] refuses to save a comment with more fields or values than it reads`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const numbered = (count: number) =>
        Array.from({ length: count }, (_, i) => `V${i}`);
      const saves = async (fields: string[]) => {
        using file = await tl.open(await flacHolding(fields));
        file.tag().setTitle("New");
        try {
          file.save();
        } catch (error) {
          return [(error as TagLibError).message.split(":")[0], file.isValid()];
        }
        using again = await tl.open(file.getFileBuffer().slice());
        const { title, MANY } = again.properties();
        return [title, MANY?.length];
      };
      const many = (count: number) =>
        numbered(count).map((value) => `MANY=${value}`);
      expect([
        await saves(many(49_999)),
        await saves(many(50_001)),
        await saves([`MANY=${numbered(49_999).join("\0")}`]),
        await saves([`MANY=${numbered(50_000).join("\0")}`]),
        await saves([`MANY=${numbered(50_001).join("\0")}`]),
      ]).toStrictEqual([
        [["New"], 49_999],
        ["too-many-fields", true],
        [["New"], 49_999],
        ["too-many-fields", true],
        ["too-many-fields", true],
      ]);
    });

    // RFC 7845, section 5.2. A comment that states one field less than it has ends in
    // such data, whose first byte is then the length of the last field.
    it(`[${backend}] opus: data behind the fields stays when its first bit is 1`, async () => {
      const behind = async (last: string) => {
        const seed = await edited(
          new Uint8Array(await readFile(FIXTURE_PATH.opus)),
          (file) => file.setProperties({ ZZZ: [last] }),
        );
        const source = Buffer.from(seed.bytes);
        const vendor = source.indexOf("OpusTags") + 8;
        const count = vendor + 4 + source.readUInt32LE(vendor);
        source.writeUInt32LE(source.readUInt32LE(count) - 1, count);
        const once = await edited(source, (f) => f.tag().setTitle("New"));
        const twice = await edited(once.bytes, (f) => f.tag().setAlbum("B"));
        const { title, album, ZZZ } = twice.all;
        const data = cat(
          Uint8Array.of(4 + last.length, 0, 0, 0),
          utf8(`ZZZ=${last}`),
        );
        return [
          title,
          album,
          ZZZ,
          Buffer.from(twice.bytes).includes(Buffer.from(data)),
        ];
      };
      expect([await behind("12345"), await behind("1234")]).toStrictEqual([
        [["New"], ["B"], undefined, true],
        [["New"], ["B"], undefined, false],
      ]);
    });

    it(`[${backend}] a comment longer than a page, opened in part`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-xiph-"));
      const path = join(dir, "long.ogg");
      try {
        using seed = await tl.open(new Uint8Array(await readFile(PATHS.ogg)));
        seed.setProperties({ LONG: "l".repeat(200_000), ZQZ: "tilde" });
        seed.save();
        const bytes = Buffer.from(seed.getFileBuffer());
        bytes.write("Z~Z=", bytes.indexOf("ZQZ="));
        await writeFile(path, bytes);
        const file = await tl.open(path, { partial: true });
        file.tag().setTitle("New");
        await file.saveToFile();
        file.dispose();
        using saved = await tl.open(path);
        expect([
          saved.getProperty("Z~Z"),
          saved.getProperty("LONG")?.[0]?.length,
          saved.tag().title,
        ]).toStrictEqual([["tilde"], 200_000, "New"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
