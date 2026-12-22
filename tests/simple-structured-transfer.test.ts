/**
 * Thin-4: the Simple API's typed TagInput normalization only writes TagInput
 * fields. Lyrics are text, and one of them. Pictures, ratings and chapters are
 * ignored by applyTags() and must travel through the dedicated AudioFile APIs
 * instead of being cast into text properties.
 */

import { beforeAll, describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { getTagLib } from "../src/simple/index.ts";
import { applyTags, readTags } from "../src/simple/index.ts";
import { TEST_PICTURES } from "./test-utils.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { useSimpleBackend } from "./simple-backend.ts";

async function runTransferScenario(): Promise<void> {
  const taglib = await getTagLib();
  const seed = await taglib.open(
    new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
  );
  let sourceBytes: Uint8Array;
  try {
    seed.setProperties({ title: ["Transfer Title"], artist: ["Writer"] });
    seed.setPictures([
      {
        mimeType: TEST_PICTURES.frontCover.mimeType,
        data: TEST_PICTURES.frontCover.data,
        type: "FrontCover",
      },
    ]);
    seed.setRatings([{ rating: 0.8 }]);
    seed.setLyrics([{ text: "line one" }]);
    seed.setChapters([{ startTimeMs: 0, title: "Intro" }]);
    expect(seed.save()).toStrictEqual(true);
    sourceBytes = seed.getFileBuffer();
  } finally {
    seed.dispose();
  }

  const sourceTags = await readTags(sourceBytes);
  expect(sourceTags.pictures?.length).toStrictEqual(1);
  expect(sourceTags.ratings?.length).toStrictEqual(1);
  expect(sourceTags.lyrics?.length).toStrictEqual(1);
  expect(sourceTags.chapters?.length).toStrictEqual(1);

  const targetSource = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
  const transferred = (await applyTags(targetSource, sourceTags)).bytes;

  const target = await taglib.open(transferred);
  let targetBytes: Uint8Array;
  try {
    const props = target.properties() as Record<string, unknown>;
    expect(props.title).toStrictEqual(["Transfer Title"]);
    expect(props.artist).toStrictEqual(["Writer"]);
    for (const key of ["pictures", "ratings", "lyrics", "chapters"]) {
      expect(
        Object.hasOwn(props, key),
        `${key} leaked into the text PropertyMap`,
      ).toStrictEqual(false);
    }
    expect(target.getPictures()).toStrictEqual([]);
    expect(target.getRatings()).toStrictEqual([]);
    expect(target.getLyrics()).toStrictEqual([{ text: "line one" }]);
    expect(target.getChapters()).toStrictEqual([]);

    target.setPictures(sourceTags.pictures ?? []);
    target.setRatings(sourceTags.ratings ?? []);
    target.setLyrics(sourceTags.lyrics ?? []);
    target.setChapters(sourceTags.chapters ?? []);
    expect(target.save()).toStrictEqual(true);
    targetBytes = target.getFileBuffer();
  } finally {
    target.dispose();
  }

  const reopened = await taglib.open(targetBytes);
  try {
    expect(reopened.getPictures()).toStrictEqual(sourceTags.pictures);
    expect(reopened.getRatings()).toStrictEqual(sourceTags.ratings);
    expect(
      reopened.getLyrics().map((entry) => entry.text),
      "lyrics did not transfer through the dedicated API",
    ).toStrictEqual(["line one"]);
    expect(
      reopened.getChapters().map((chapter) => ({
        startTimeMs: chapter.startTimeMs,
        title: chapter.title,
      })),
      "chapters did not transfer through the dedicated API",
    ).toStrictEqual([{ startTimeMs: 0, title: "Intro" }]);
  } finally {
    reopened.dispose();
  }
}

describe("Simple API structured transfer [wasi]", () => {
  beforeAll(() => useSimpleBackend(false));
  it("keeps structured metadata off the PropertyMap path", runTransferScenario);
});

describe("Simple API structured transfer [emscripten]", () => {
  beforeAll(() => useSimpleBackend(true));
  it("keeps structured metadata off the PropertyMap path", runTransferScenario);
});
