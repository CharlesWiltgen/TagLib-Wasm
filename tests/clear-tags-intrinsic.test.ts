/**
 * clearTags() keeps data that the audio needs to play as it should: it is a
 * property of the audio, not metadata (owner decision, 2026-12-20). Without
 * iTunSMPB, players do not know how much silence to skip, and albums that run
 * together get short gaps.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { clearTags } from "../src/simple/index.ts";
import { setBufferMode } from "../src/simple/config.ts";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";

const GAPLESS = " 00000000 00000840 00000218 00000000008325A8";
const ATOM = "----:com.apple.iTunes:iTunSMPB";
const MASK = "WAVEFORMATEXTENSIBLE_CHANNEL_MASK";

const latin1 = (data: Uint8Array) => Buffer.from(data).toString("latin1");
const fixture = async (path: string) =>
  new Uint8Array(await readFile(join(import.meta.dirname, path)));

/** An MP3 with one ID3v2.4 frame beside its title. */
async function mp3(id: string, body: string): Promise<Uint8Array> {
  const frame = (name: string, text: string) =>
    `${name}\x00\x00\x00${String.fromCharCode(text.length)}\x00\x00${text}`;
  const frames = frame("TIT2", "\x00Title") + frame(id, body);
  const tag = `ID3\x04\x00\x00\x00\x00\x00${String.fromCharCode(frames.length)}`;
  const audio = await fixture("test-files/mp3/kiss-snippet.mp3");
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(tag + frames, "latin1"),
      audio.subarray(-20_000),
    ]),
  );
}

afterAll(() => setBufferMode(false));

describe("clearTags keeps what belongs to the audio", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (data: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(data.slice());
    const edited = async (path: string, edit: (file: AudioFile) => void) => {
      const file = await open(await fixture(path));
      edit(file);
      file.setProperty("title", "Title");
      expect(file.save()).toBe(true);
      const data = new Uint8Array(file.getFileBuffer());
      file.dispose();
      return data;
    };
    const frames = (id: string) => (file: AudioFile) =>
      file.getId3v2Frames(id).map(({ data }) => latin1(data));

    const CASES: [
      string,
      () => Promise<Uint8Array>,
      (file: AudioFile) => unknown,
    ][] = [
      [
        "the gapless information of an M4A, behind the track",
        () =>
          edited("test-files/mp4/kiss-snippet.m4a", (file) =>
            file.setMP4Item(ATOM, GAPLESS),
          ),
        (file) => {
          const data = latin1(file.getFileBuffer());
          const behind = data.indexOf("iTunSMPB") > data.indexOf("trak");
          return [file.getMP4Item(ATOM), behind];
        },
      ],
      [
        "the gapless information in an MP3 comment",
        () => mp3("COMM", `\x00engiTunSMPB\x00${GAPLESS}`),
        frames("COMM"),
      ],
      [
        "the gapless information in an MP3 text field",
        () => mp3("TXXX", `\x00iTunSMPB\x00${GAPLESS}`),
        frames("TXXX"),
      ],
      [
        "the gapless information in an MP3 text field in UTF-16",
        () => {
          const wide = (text: string) =>
            `\xff\xfe${latin1(Buffer.from(text, "utf16le"))}`;
          const short = GAPLESS.slice(0, 27);
          return mp3("TXXX", `\x01${wide("iTunSMPB")}\x00\x00${wide(short)}`);
        },
        frames("TXXX"),
      ],
      [
        "the gapless information in an MP3 text field in big-endian UTF-16",
        () => {
          const wide = (text: string) =>
            latin1(Buffer.from(text, "utf16le").swap16());
          const short = GAPLESS.slice(0, 27);
          return mp3("TXXX", `\x02${wide("iTunSMPB")}\x00\x00${wide(short)}`);
        },
        frames("TXXX"),
      ],
      [
        "the speaker layout of a FLAC",
        () =>
          edited("test-files/flac/kiss-snippet.flac", (file) =>
            file.setProperty(MASK, "0x003F"),
          ),
        (file) => file.getProperty(MASK),
      ],
      [
        "the cue sheet of a FLAC",
        () => edited("../lib/taglib/tests/data/silence-44-s.flac", () => {}),
        (file) => latin1(file.getFileBuffer()).includes("1234567890123"),
      ],
    ];
    for (const [name, make, read] of CASES) {
      it(`[${backend}] ${name}`, async () => {
        setBufferMode(backend === "emscripten");
        const source = await make();
        const before = await open(source);
        const expected = read(before);
        before.dispose();
        expect(expected).toBeTruthy();

        const after = await open(await clearTags(source));
        expect(read(after)).toStrictEqual(expected);
        expect(after.getProperty("title")).toBeUndefined();
        after.dispose();
      });
    }

    for (const path of ["mp3/kiss-snippet.mp3", "aac/empty1s.aac"]) {
      it(`[${backend}] the timed lyrics and events of ${path} go`, async () => {
        setBufferMode(backend === "emscripten");
        const lines = [{ timeMs: 5, text: "La" }];
        const events = [{ timeMs: 5, type: 3 }];
        const source = await edited(`test-files/${path}`, (file) => {
          file.setSynchronizedLyrics([{ language: "eng", lines }]);
          file.setEventTimingCodes({ events });
        });
        const timed = async (data: Uint8Array) => {
          const file = await open(data);
          const ids = ["SYLT", "ETCO", "TIT2"];
          const counts = ids.map((id) => file.getId3v2Frames(id).length);
          file.dispose();
          return counts;
        };
        expect(await timed(source)).toStrictEqual([1, 1, 1]);
        expect(await timed(await clearTags(source))).toStrictEqual([0, 0, 0]);
      });
    }

    it(`[${backend}] a text field without a name goes, whatever it says`, async () => {
      setBufferMode(backend === "emscripten");
      const source = await mp3("TXXX", "\x00\x00see iTunSMPB for details");
      const after = await open(await clearTags(source));
      expect(after.getId3v2Frames("TXXX")).toStrictEqual([]);
      after.dispose();
    });
  }
});

/** An APEv2 tag of one text item. */
function apeTag(key: string, text: string): Buffer {
  const number = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    return bytes;
  };
  const item = Buffer.concat([
    number(text.length),
    number(0),
    Buffer.from(`${key}\0${text}`, "latin1"),
  ]);
  return Buffer.concat([
    item,
    Buffer.from("APETAGEX", "latin1"),
    ...[2000, item.length + 32, 1, 0, 0, 0].map(number),
  ]);
}

describe("clearTags clears what a read does not show", () => {
  // The first tag has a total in its number, so the one of the APEv2 tag, another
  // one, is not shown. It would be, once the number is gone.
  for (const backend of ["wasi", "emscripten"] as const) {
    it.each([
      ["TRCK", "TRACKTOTAL", "trackNumber"],
      ["TRCK", "TOTALTRACKS", "trackNumber"],
      ["TPOS", "DISCTOTAL", "discNumber"],
      ["TPOS", "TOTALDISCS", "discNumber"],
    ])(`[${backend}] %s 3/14 beside %s 13`, async (id, key, property) => {
      setBufferMode(backend === "emscripten");
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const source = new Uint8Array(
        Buffer.concat([await mp3(id, "\x003/14"), apeTag(key, "13")]),
      );
      const seen = async (data: Uint8Array) => {
        using file = await tl.open(data.slice());
        return [file.properties(), latin1(data).includes(key)];
      };
      expect([
        await seen(source),
        await seen(await clearTags(source)),
      ]).toStrictEqual([
        [{ title: ["Title"], [property]: ["3/14"] }, true],
        [{}, false],
      ]);
    });
  }
});
