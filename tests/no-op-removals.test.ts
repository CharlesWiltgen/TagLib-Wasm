/**
 * A call that removes nothing is no edit (taglib-mfmy.66): the save then writes
 * nothing, so an ID3v2.3 tag is not upgraded and the file keeps its bytes. A
 * removal still reaches what a file holds and no getter shows.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
type Edit = (file: AudioFile) => unknown;

const FILES = [
  "aac/empty1s.aac",
  "aiff/kiss-snippet.aiff",
  "flac/kiss-snippet.flac",
  "matroska/kiss-snippet.mka",
  "mod/mod-id3-title.mod",
  "mp3/kiss-snippet.mp3",
  "mp4/kiss-snippet.m4a",
  "ogg/kiss-snippet.ogg",
  "tta/kiss-snippet.tta",
  "wav/kiss-snippet.wav",
  "wma/kiss-snippet.wma",
  "wv/kiss-snippet.wv",
  "ape/mac-399-tagged.ape",
  "mpc/click.mpc",
  "dsf/empty10ms.dsf",
  "dff/empty10ms.dff",
];

/** Samples that TagLib ships, in lib/taglib/tests/data. */
const TAGLIB_DATA = ["ape", "mpc", "dsf", "dff"];

const ANY = FILES.map((file) => file.split("/")[0]);
const ID3V2 = ["aac", "aiff", "flac", "mp3", "tta", "wav", "dsf", "dff"];
const MPEG = ["aac", "mp3"];
const BWF = ["flac", "wav"];
const ATOM = "----:com.x:NOPE";

/** Each call, and the formats that take it. */
const REMOVALS: Record<string, [string[], Edit]> = {
  "setPictures([])": [ANY, (f) => f.setPictures([])],
  "removePictures()": [ANY, (f) => f.removePictures()],
  "setRatings([])": [ANY, (f) => f.setRatings([])],
  "setLyrics([])": [ANY, (f) => f.setLyrics([])],
  "stripId3Tags()": [ANY, (f) => f.stripId3Tags()],
  "removeProperty()": [ANY, (f) => f.removeProperty("mood")],
  'setProperty("")': [ANY, (f) => f.setProperty("trackTotal", "")],
  "setProperties([])": [ANY, (f) => f.setProperties({ mood: [], bpm: [] })],
  "removeId3v2Frames()": [ID3V2, (f) => f.removeId3v2Frames("XYZW")],
  "setId3v2Frames([])": [ID3V2, (f) => f.setId3v2Frames("XYZW", [])],
  "setChapters([])": [[...MPEG, "mp4"], (f) => f.setChapters([])],
  "setSynchronizedLyrics([])": [MPEG, (f) => f.setSynchronizedLyrics([])],
  "setEventTimingCodes(null)": [MPEG, (f) => f.setEventTimingCodes(null)],
  "setBextData(null)": [BWF, (f) => f.setBextData(null)],
  "setIxml(null)": [BWF, (f) => f.setIxml(null)],
  "removeMP4Item()": [["mp4"], (f) => f.removeMP4Item(ATOM)],
  'setMP4Item("")': [["mp4"], (f) => f.setMP4Item(ATOM, "")],
};

async function open(backend: Backend, bytes: Uint8Array): Promise<AudioFile> {
  const tl = await TagLib.initialize({ forceWasmType: backend });
  return tl.open(bytes.slice());
}

/** The file after `edit` and a save, and whether the edit counted as one. */
async function edited(backend: Backend, source: Uint8Array, edit: Edit) {
  const file = await open(backend, source);
  try {
    edit(file);
    const { handle } = file as unknown as { handle: { isEdited(): boolean } };
    const counted = handle.isEdited();
    expect(file.save()).toBe(true);
    return { bytes: new Uint8Array(file.getFileBuffer()), counted };
  } finally {
    file.dispose();
  }
}

const same = (a: Uint8Array, b: Uint8Array) =>
  Buffer.from(a).equals(Buffer.from(b));

async function fixture(path: string): Promise<Uint8Array> {
  const [format, name] = path.split("/");
  const file = TAGLIB_DATA.includes(format)
    ? join("../lib/taglib/tests/data", name)
    : join("test-files", path);
  return new Uint8Array(await readFile(join(import.meta.dirname, file)));
}

const syncsafe = (n: number) =>
  [n >> 21, n >> 14, n >> 7, n].map((byte) => byte & 127);

/** An MP3 with an ID3v2 tag of `frames`: ID, body, second flag byte. */
async function mp3(
  version: 3 | 4,
  frames: [string, string, number?][],
  end: Uint8Array = new Uint8Array(),
): Promise<Uint8Array> {
  const body = Buffer.concat(
    frames.flatMap(([id, text, flag = 0]) => {
      const bytes = Buffer.from(text, "latin1");
      const rest = [...syncsafe(bytes.length), 0, flag];
      return [Buffer.from(id, "latin1"), Uint8Array.from(rest), bytes];
    }),
  );
  const head = [0x49, 0x44, 0x33, version, 0, 0, ...syncsafe(body.length)];
  const audio = (await fixture("mp3/kiss-snippet.mp3")).subarray(-20_000, -128);
  return new Uint8Array(
    Buffer.concat([Uint8Array.from(head), body, audio, end]),
  );
}

describe("a call that removes nothing is no edit", () => {
  for (const backend of BACKENDS) {
    for (const path of FILES) {
      it(`[${backend}] ${path}`, async () => {
        const format = path.split("/")[0];
        const source = await fixture(path);
        const rewritten: string[] = [];
        for (const [name, [formats, remove]] of Object.entries(REMOVALS)) {
          if (!formats.includes(format)) continue;
          // The first one can find something to remove, the second cannot.
          const { bytes } = await edited(backend, source, remove);
          const again = await edited(backend, bytes, remove);
          if (again.counted || !same(again.bytes, bytes)) rewritten.push(name);
        }
        expect(rewritten).toStrictEqual([]);
      });
    }

    it(`[${backend}] an ID3v2.3 tag keeps its version`, async () => {
      const source = await mp3(3, [["TIT2", "\x00Title"]]);
      const { bytes } = await edited(backend, source, (file) => {
        for (const [formats, remove] of Object.values(REMOVALS)) {
          if (formats.includes("mp3")) remove(file);
        }
      });
      expect(same(bytes, source)).toBe(true);
    });

    it(`[${backend}] broadcast data written back as it was read is no edit`, async () => {
      const source = await fixture("flac/bext-ixml.flac");
      const { counted } = await edited(backend, source, (file) => {
        expect(file.getBextData()).toBeDefined();
        expect(file.getIxml()).toBeDefined();
        file.setBextData(file.getBextData() ?? null);
        file.setIxml(file.getIxml() ?? null);
      });
      expect(counted).toBe(false);
    });
  }
});

// taglib-mfmy.81: a list the format stores as it was is no edit. WavPack's
// APEv2 tag has one front and one back slot; an MP4 cover has no type.
describe("a picture list the file stores as it was", () => {
  const png = (mark: string) =>
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, ...Buffer.from(mark, "latin1")]);
  for (const backend of BACKENDS) {
    it(`[${backend}] is no edit`, async () => {
      const counted: Record<string, boolean> = {};
      const cases: [string, Edit][] = [
        [
          "wv/kiss-snippet.wv",
          (f) => f.setPictures([...f.getPictures()].reverse()),
        ],
        [
          "mp4/kiss-snippet.m4a",
          (f) =>
            f.setPictures(
              f.getPictures().map((p) => ({ ...p, type: "BackCover" })),
            ),
        ],
      ];
      for (const [path, edit] of cases) {
        const { bytes } = await edited(backend, await fixture(path), (f) => {
          f.addPicture({
            type: "FrontCover",
            mimeType: "image/png",
            data: png("F"),
          });
          f.addPicture({
            type: "BackCover",
            mimeType: "image/png",
            data: png("B"),
          });
        });
        counted[path] = (await edited(backend, bytes, edit)).counted;
      }
      expect(counted).toStrictEqual({
        "wv/kiss-snippet.wv": false,
        "mp4/kiss-snippet.m4a": false,
      });
    });
  }
});

describe("MP4 items in another order", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] are no edit`, async () => {
      const { bytes } = await edited(
        backend,
        await fixture("mp4/kiss-snippet.m4a"),
        (f) => {
          f.setMP4Item("----:com.x:A", "1");
          f.setMP4Item("----:com.x:B", "2");
        },
      );
      const { counted } = await edited(backend, bytes, (f) =>
        f.setMP4FreeformItems([...f.getMP4FreeformItems()].reverse()),
      );
      expect(counted).toBe(false);
    });
  }
});

describe("a removal on a file that failed to save", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] is an error, not a removal of nothing`, async () => {
      const file = await open(backend, await fixture("mp3/kiss-snippet.mp3"));
      try {
        (
          file as unknown as { handle: { invalidate(): void } }
        ).handle.invalidate();
        const silent = Object.entries(REMOVALS).filter(
          ([, [formats, remove]]) => {
            if (!formats.includes("mp3")) return false;
            try {
              remove(file);
              return true;
            } catch {
              return false;
            }
          },
        );
        expect(silent.map(([name]) => name)).toStrictEqual([]);
      } finally {
        file.dispose();
      }
    });
  }
});

describe("a removal reaches what no getter shows", () => {
  const MARKER = "MARKER";
  const marked = (bytes: Uint8Array, marker: string) =>
    Buffer.from(bytes).includes(Buffer.from(marker, "latin1"));

  for (const backend of BACKENDS) {
    /** Whether `marker` is still there after the removal and a save. */
    const left = async (source: Uint8Array, remove: Edit, marker = MARKER) => {
      expect(marked(source, marker)).toBe(true);
      const { bytes } = await edited(backend, source, remove);
      return marked(bytes, marker);
    };

    const PROTECTED: [string, string, Edit][] = [
      ["removeProperty()", "TIT2", (f) => f.removeProperty("title")],
      ["removePictures()", "APIC", (f) => f.removePictures()],
      ["setPictures([])", "APIC", (f) => f.setPictures([])],
      ["setRatings([])", "POPM", (f) => f.setRatings([])],
      ["setSynchronizedLyrics([])", "SYLT", (f) => f.setSynchronizedLyrics([])],
      ["setEventTimingCodes(null)", "ETCO", (f) => f.setEventTimingCodes(null)],
      ["removeId3v2Frames()", "XYZW", (f) => f.removeId3v2Frames("XYZW")],
    ];
    for (const [name, id, remove] of PROTECTED) {
      it(`[${backend}] a protected ${id} frame, with ${name}`, async () => {
        const ENCRYPTED = 0x04;
        const source = await mp3(4, [
          ["TALB", "\x00Album"],
          [id, `\x01\x00${MARKER}`, ENCRYPTED],
        ]);
        expect(await left(source, remove)).toBe(false);
      });
    }

    it(`[${backend}] a credit beside others`, async () => {
      const credits = `\x00producer\x00${MARKER}\x00mix\x00Mixer`;
      const source = await mp3(4, [["TIPL", credits]]);
      expect(await left(source, (f) => f.removeProperty("producer"))).toBe(
        false,
      );
    });

    it(`[${backend}] an odd ID3v1 year`, async () => {
      const block = Buffer.alloc(128);
      block.write("TAG", 0, "latin1");
      block.write("T", 3, "latin1");
      block.write("????", 93, "latin1");
      const source = await mp3(4, [["TALB", "\x00Album"]], block);
      expect(await left(source, (f) => f.removeProperty("date"), "????")).toBe(
        false,
      );
    });

    it(`[${backend}] a rating that does not read as one`, async () => {
      const flac = await fixture("flac/kiss-snippet.flac");
      const { bytes } = await edited(backend, flac, (f) =>
        f.setProperty("RATING", MARKER),
      );
      expect(await left(bytes, (f) => f.setRatings([]))).toBe(false);
    });

    it(`[${backend}] broadcast data behind an empty chunk`, async () => {
      const wav = Buffer.from(await fixture("wav/kiss-snippet.wav"));
      const chunk = (text: string) => {
        const head = Buffer.from("bext\0\0\0\0", "latin1");
        head.writeUInt32LE(text.length, 4);
        return Buffer.concat([head, Buffer.from(text, "latin1")]);
      };
      const bytes = Buffer.concat([wav, chunk(MARKER), chunk("")]);
      bytes.writeUInt32LE(bytes.length - 8, 4);
      expect(
        await left(new Uint8Array(bytes), (f) => f.setBextData(null)),
      ).toBe(false);
    });

    it(`[${backend}] iXML that is not valid text`, async () => {
      const wav = await fixture("wav/kiss-snippet.wav");
      const { bytes } = await edited(backend, wav, (f) =>
        f.setIxml(`<${MARKER}>~~</${MARKER}>`),
      );
      const at = Buffer.from(bytes).indexOf("~~");
      bytes.set([0xff, 0xfe], at);
      expect(await left(bytes, (f) => f.setIxml(null))).toBe(false);
    });
  }
});
