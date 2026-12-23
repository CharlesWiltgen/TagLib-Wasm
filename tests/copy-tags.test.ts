/**
 * @fileoverview What readTags() gives, a write of it to another file keeps: every text
 * field, those with names of their own, and the lyrics (taglib-mfmy.118).
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { PROPERTIES } from "../src/constants.ts";
import {
  applyTags,
  applyTagsToFile,
  clearTags,
  readTags,
  writeTagsBatch,
} from "../src/simple.ts";
import type { TagLibError } from "../src/errors.ts";
import { TagLib } from "../src/taglib.ts";
import type { PropertyMap } from "../src/types.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { useSimpleBackend } from "./simple-backend.ts";

const { flac, m4a, mp3, ogg } = FIXTURE_PATH;

/** A value for each field, in the form that every format can store. */
const VALUES: Record<string, string> = {
  bpm: "120",
  compilation: "1",
  date: "2001-02-03",
  discNumber: "1",
  itunesAdvisory: "1",
  r128AlbumGain: "-256",
  r128TrackGain: "-512",
  totalDiscs: "2",
  totalTracks: "12",
  trackNumber: "3",
};

for (const backend of ["wasi", "emscripten"] as const) {
  describe(`[${backend}] tags of one file written to another`, () => {
    const sourceBytes = async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using file = await tl.open(new Uint8Array(await readFile(flac)));
      const fields = Object.keys(PROPERTIES).filter(
        (key) => key !== "lyrics" && key !== "appleGaplessInfo",
      );
      const values: PropertyMap = { MYCUSTOM: ["mine", "too"] };
      for (const key of fields) values[key] = [VALUES[key] ?? `a ${key}`];
      file.setProperties(values, { strict: true });
      file.setLyrics([{ text: "One line" }]);
      file.save();
      return file.getFileBuffer();
    };

    it("arrive with every field, the custom ones and the lyrics", async () => {
      await useSimpleBackend(backend === "emscripten");
      const source = await sourceBytes();
      const tags = await readTags(source);
      const dir = await mkdtemp(join(tmpdir(), "copy-tags-"));
      try {
        const [byPath, batched] = [join(dir, "a.ogg"), join(dir, "b.ogg")];
        await writeFile(byPath, await readFile(ogg));
        await writeFile(batched, await readFile(ogg));
        const applied = await applyTags(ogg, tags, { strict: true });
        const toFile = await applyTagsToFile(byPath, tags);
        const { items } = await writeTagsBatch([{ path: batched, tags }]);
        expect([applied.notStored, toFile, items]).toStrictEqual([
          [],
          { notStored: [], leftOut: [] },
          [
            {
              status: "ok",
              path: batched,
              data: { notStored: [], leftOut: [] },
            },
          ],
        ]);
        for (const copy of [applied.bytes, byPath, batched]) {
          expect(await readTags(copy)).toStrictEqual(tags);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("arrive in the other formats, which name what they cannot hold", async () => {
      await useSimpleBackend(backend === "emscripten");
      const tags = {
        publisher: ["Pub"],
        MYCUSTOM: ["mine"],
        lyrics: [{ text: "One line" }],
        title: "T",
      };
      const mod = "lib/taglib/tests/data/test.mod";
      const seen: unknown[] = [];
      for (const target of [mp3, m4a, mod]) {
        const { bytes, notStored } = await applyTags(target, tags);
        const { publisher, lyrics, ...rest } = await readTags(bytes);
        const custom = (rest as Record<string, unknown>).MYCUSTOM;
        seen.push([notStored, publisher, custom, lyrics]);
      }
      const all = [[], ["Pub"], ["mine"], [{ text: "One line" }]];
      expect(seen).toStrictEqual([
        all,
        all,
        [["publisher", "MYCUSTOM", "lyrics"], undefined, undefined, undefined],
      ]);
    });

    // Owner decision, 2026-12-20: what the audio needs to play as it should is a property
    // of the audio. A rating and chapters have methods of their own.
    it("leave the target's own audio data, rating and chapters alone", async () => {
      await useSimpleBackend(backend === "emscripten");
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const names = [
        "WAVEFORMATEXTENSIBLE_CHANNEL_MASK",
        "appleGaplessInfo",
        "RATING",
        "CHAPTER001",
        "CHAPTER001NAME",
        "CHAPTER001URL",
        "composer",
      ];
      const own = async (path: string, name: string, rating: number) => {
        using file = await tl.open(new Uint8Array(await readFile(path)));
        for (const key of names) file.setProperty(key, name);
        file.setRating(rating);
        file.save();
        return file.getFileBuffer();
      };
      const tags = await readTags(await own(flac, "source", 0.4));
      for (const target of [flac, ogg, m4a, mp3]) {
        const before = await own(target, "target", 1);
        using old = await tl.open(before);
        expect(old.getProperty("appleGaplessInfo")).toStrictEqual(["target"]);
        const { bytes, notStored } = await applyTags(before, tags);
        using file = await tl.open(bytes);
        const values = names.map((key) => file.getProperty(key));
        // tags.ratings has the rating; nothing else has the chapters.
        expect([notStored, file.getRating(), values]).toStrictEqual([
          ["CHAPTER001", "CHAPTER001NAME", "CHAPTER001URL"],
          old.getRating(),
          names.map((key) =>
            key === "composer" ? ["source"] : old.getProperty(key),
          ),
        ]);
      }
      const reported = [];
      for (const ratings of [undefined, []]) {
        const { notStored } = await applyTags(ogg, {
          ...tags,
          ratings,
        } as object);
        reported.push(notStored.includes("RATING"));
      }
      expect(reported).toStrictEqual([true, true]);
    });

    const AUDIO_DATA = {
      wma: [
        "ISVBR",
        "VBRPEAK",
        "PEAKVALUE",
        "AVERAGELEVEL",
        "DEVICECONFORMANCETEMPLATE",
        "WMFSDKVERSION",
        "WMFSDKNEEDED",
        "MEDIAFOUNDATIONVERSION",
        "WM/WMADRCAVERAGEREFERENCE",
        "WM/WMADRCAVERAGETARGET",
        "WM/WMADRCPEAKREFERENCE",
        "WM/WMADRCPEAKTARGET",
      ],
      mp3: [
        "MP3GAIN_UNDO",
        "MP3GAIN_MINMAX",
        "MP3GAIN_ALBUM_MINMAX",
        "LENGTH",
        "COMMENT:ITUNSMPB",
      ],
      m4a: [
        "REPLAYGAIN_UNDO",
        "REPLAYGAIN_TRACK_MINMAX",
        "REPLAYGAIN_ALBUM_MINMAX",
        "ENCODING PARAMS",
        "appleGaplessInfo",
      ],
    };
    for (const format of ["wma", "mp3", "m4a"] as const) {
      it(`and clearTags() leave what a ${format} file says about its audio`, async () => {
        await useSimpleBackend(backend === "emscripten");
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const path =
          format === "wma"
            ? "lib/taglib/tests/data/lossless.wma"
            : FIXTURE_PATH[format];
        const names = AUDIO_DATA[format];
        const saying = async (value: string) => {
          using file = await tl.open(new Uint8Array(await readFile(path)));
          for (const name of [...names, "title"]) file.setProperty(name, value);
          file.save();
          return file.getFileBuffer();
        };
        const target = await saying("0");
        const { bytes, notStored } = await applyTags(
          target,
          await readTags(await saying("1")),
          { strict: true },
        );
        const said = async (from: Uint8Array) => {
          using file = await tl.open(from);
          return [
            file.tag().title,
            ...names.map((name) => file.getProperty(name)),
          ];
        };
        const [, ...own] = await said(target);
        expect(own).not.toContain(undefined);
        expect([
          notStored,
          await said(bytes),
          await said(await clearTags(target)),
        ]).toStrictEqual([[], ["1", ...own], ["", ...own]]);
      });
    }

    it("name a field that Matroska reads as another", async () => {
      await useSimpleBackend(backend === "emscripten");
      const mka = FIXTURE_PATH.mka;
      const { bytes, notStored } = await applyTags(mka, {
        ENCODER: ["Lavf"],
        title: "T",
      } as object);
      const { title, encodedBy } = await readTags(bytes);
      const before = await readTags(mka);
      expect([notStored, title, encodedBy]).toStrictEqual([
        ["ENCODER"],
        ["T"],
        before.encodedBy,
      ]);
    });

    it("refuse a value of a wrong type instead of leaving it out", async () => {
      await useSimpleBackend(backend === "emscripten");
      const wrong: Record<string, unknown>[] = [
        { composer: 5 },
        { MYCUSTOM: 5 },
        ...["year", "track", "discNumber", "totalTracks", "bpm"].flatMap(
          (field) =>
            [null, Number.NaN, {}].map((value) => ({ [field]: value })),
        ),
        { bpm: "fast" },
        { r128TrackGain: null },
        { r128AlbumGain: "loud" },
        { compilation: "no" },
        { compilation: null },
        { advisory: "bogus" },
        { lyrics: [null] },
      ];
      const seen = [];
      for (const tags of wrong) {
        const error = await applyTags(mp3, tags as object).catch(
          (thrown: unknown) => thrown,
        );
        seen.push([tags, (error as { code?: string }).code]);
      }
      expect(seen).toStrictEqual(
        wrong.map((tags) => [tags, "INVALID_ARGUMENT"]),
      );
    });

    it("does not report what the raw properties beside them write", async () => {
      await useSimpleBackend(backend === "emscripten");
      const dir = await mkdtemp(join(tmpdir(), "copy-tags-"));
      try {
        const path = join(dir, "a.flac");
        await writeFile(path, await readFile(flac));
        const text = { CHAPTER001NAME: ["Intro"], RATING: ["80"] };
        // Another spelling names the same property.
        const tags = { title: "Old", ALBUM: "No", year: 1, ...text } as object;
        const properties = {
          CHAPTER001NAME: ["Intro"],
          rating: ["80"],
          TITLE: ["New"],
          album: ["Yes"],
          DATE: ["2001"],
        };
        const { items } = await writeTagsBatch([{ path, tags, properties }], {
          strict: true,
        });
        const { title, album, date, ...rest } = await readTags(path);
        const { CHAPTER001NAME, RATING } = rest as Record<string, unknown>;
        expect([
          items,
          [title, album, date],
          { CHAPTER001NAME, RATING },
        ]).toStrictEqual([
          [{ status: "ok", path, data: { notStored: [], leftOut: [] } }],
          [["New"], ["Yes"], "2001"],
          text,
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("take a number as text, and an empty text as a removal", async () => {
      await useSimpleBackend(backend === "emscripten");
      const numbers = { discNumber: "2", totalTracks: "09", bpm: "120" };
      const { bytes } = await applyTags(flac, numbers as object);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const read = async (from: Uint8Array) => {
        using file = await tl.open(from);
        return Object.keys(numbers).map((key) => file.getProperty(key));
      };
      const none = { discNumber: "", totalTracks: "", bpm: " " };
      const removed = await applyTags(bytes, none as object);
      expect([await read(bytes), await read(removed.bytes)]).toStrictEqual([
        [["2"], ["09"], ["120"]],
        [undefined, undefined, undefined],
      ]);
    });

    // Two fields can state one property. The property itself counts, unless only the
    // other one differs from what the file has.
    it("name the field that loses against another one of its property", async () => {
      await useSimpleBackend(backend === "emscripten");
      const { bytes: source } = await applyTags(flac, {
        date: "1986-05-01",
        trackNumber: "1/9",
        itunesAdvisory: ["1"],
      });
      const { bytes: target } = await applyTags(flac, {
        date: "2001",
        trackNumber: "7",
        itunesAdvisory: ["2"],
      });
      const read = await readTags(source);
      const pairs = [
        ["year", 1999, "date", "1999"],
        ["track", 5, "trackNumber", "5/9"],
        ["advisory", "unspecified", "itunesAdvisory", undefined],
      ] as const;
      const seen: unknown[] = [];
      for (const [form, value, property] of pairs) {
        const tags = { ...read, [form]: value };
        const strict = await applyTags(target, tags, { strict: true }).catch(
          (error: unknown) => (error as { details?: unknown }).details,
        );
        for (const to of [target, source]) {
          const { bytes, notStored } = await applyTags(to, tags);
          seen.push([notStored, (await readTags(bytes))[property]]);
        }
        seen.push(strict);
      }
      expect(seen).toStrictEqual(
        pairs.flatMap(([form, , property, written]) => [
          [[form], read[property]],
          [[], written],
          { keys: [form], format: "FLAC" },
        ]),
      );
    });

    it("keep both fields of a property where they agree, also on none", async () => {
      await useSimpleBackend(backend === "emscripten");
      const { bytes } = await applyTags(
        flac,
        { itunesAdvisory: ["0"], year: 1999, date: "1999-02-03" },
        { strict: true },
      );
      const read = await readTags(bytes);
      const copied = await applyTags(ogg, read, { strict: true });
      const copy = await readTags(copied.bytes);
      const none = { year: 0, date: "", advisory: "unspecified" } as const;
      const cleared = await applyTags(
        bytes,
        { ...none, itunesAdvisory: [] },
        { strict: true },
      );
      const left = await readTags(cleared.bytes);
      expect([
        [read.advisory, read.date, copy.itunesAdvisory, copy.date],
        [left.advisory, left.date, left.year],
      ]).toStrictEqual([
        ["unspecified", "1999-02-03", ["0"], "1999-02-03"],
        [undefined, undefined, undefined],
      ]);
    });

    it("are all named by a strict refusal, with what is wrong with a name", async () => {
      await useSimpleBackend(backend === "emscripten");
      const mod = "lib/taglib/tests/data/test.mod";
      const refusal = async (path: string, tags: object) => {
        const { notStored } = await applyTags(path, tags);
        const error = await applyTags(path, tags, { strict: true }).catch(
          (thrown: unknown) => thrown as TagLibError,
        );
        return [notStored, (error as TagLibError).message.split(". ")[0]];
      };
      expect([
        await refusal(mod, { artist: "A", foo: "x", year: 1, date: "2001" }),
        await refusal(flac, {
          YEAR: "1",
          track: 5,
          trackNumber: "6",
          RATING: "80",
        }),
      ]).toStrictEqual([
        [
          ["artist", "foo", "year", "date"],
          "Not every property can be stored: This MOD file did not take artist, foo, year, date: foo is no tag field",
        ],
        [
          ["YEAR", "track", "RATING"],
          "Not every property can be stored: This FLAC file did not take YEAR, track, RATING: YEAR is named year here, track differs from trackNumber, which counts, RATING states ratings as text, which only setProperty() writes",
        ],
      ]);
    });

    it("write back a rating and chapters that the file has as text", async () => {
      await useSimpleBackend(backend === "emscripten");
      const tl = await TagLib.initialize({ forceWasmType: backend });
      using file = await tl.open(new Uint8Array(await readFile(flac)));
      file.setProperties({ RATING: ["80"], CHAPTER001: ["00:00:00.000"] });
      file.save();
      const source = file.getFileBuffer();
      const tags = { ...(await readTags(source)), ratings: undefined };
      const { bytes, notStored } = await applyTags(source, tags, {
        strict: true,
      });
      expect([notStored, Buffer.compare(bytes, source)]).toStrictEqual([[], 0]);
    });

    it("say no to YEAR, another spelling of the date", async () => {
      await useSimpleBackend(backend === "emscripten");
      const { notStored } = await applyTags(flac, {
        YEAR: "1999",
        TRACKNUM: "7",
      } as object);
      expect(notStored).toStrictEqual(["YEAR", "TRACKNUM"]);
    });
  });
}
