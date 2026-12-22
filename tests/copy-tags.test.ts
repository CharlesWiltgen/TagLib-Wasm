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
      const fields = Object.keys(PROPERTIES).filter((key) => key !== "lyrics");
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

    it("refuse a value of a wrong type instead of leaving it out", async () => {
      await useSimpleBackend(backend === "emscripten");
      for (const tags of [{ composer: 5 }, { MYCUSTOM: 5 }]) {
        await expect(applyTags(mp3, tags as object)).rejects.toMatchObject({
          code: "INVALID_ARGUMENT",
        });
      }
    });
  });
}
