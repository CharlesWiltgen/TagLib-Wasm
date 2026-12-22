/**
 * @fileoverview Vorbis comment fields that TagLib does not read, or reads as something
 * else, stay in the file (src/capi/taglib_xiph_fields.h).
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { TagLib } from "../src/taglib.ts";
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
        }).toStrictEqual({
          before: SHOWN,
          hidden: [],
          plain: 0,
          titled: [SHOWN, KEPT, ["New"]],
          twice: [SHOWN, KEPT, ["B"]],
        });
      });
    }

    it(`[${backend}] can be removed, but takes no other value`, async () => {
      const source = await flacHolding(["TITLE=T", "GRößE=1", "A~B=2", "text"]);
      let refused: string[] = [];
      const { all, bytes } = await edited(source, (file) => {
        refused = file.setProperties({ GRößE: "9", "A~B": [], title: "New" });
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
  }
});
