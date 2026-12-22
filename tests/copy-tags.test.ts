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
  readTags,
  writeTagsBatch,
} from "../src/simple.ts";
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
          { notStored: [] },
          [{ status: "ok", path: batched, data: { notStored: [] } }],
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
        file.setProperties(
          Object.fromEntries(names.map((key) => [key, [name]])),
        );
        file.setRating(rating);
        file.save();
        return file.getFileBuffer();
      };
      const tags = await readTags(await own(flac, "source", 0.4));
      for (const target of [flac, ogg, m4a, mp3]) {
        const before = await own(target, "target", 1);
        using old = await tl.open(before);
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
        const { items } = await writeTagsBatch(
          [{ path, tags: { title: "New", ...text }, properties: text }],
          { strict: true },
        );
        const { title, ...rest } = await readTags(path);
        const { CHAPTER001NAME, RATING } = rest as Record<string, unknown>;
        expect([items, title, { CHAPTER001NAME, RATING }]).toStrictEqual([
          [{ status: "ok", path, data: { notStored: [] } }],
          ["New"],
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
