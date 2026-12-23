/**
 * The Simple API has one instance of TagLib. Calls made while it starts wait for that
 * start, and a start that failed is tried anew by the next call.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getTagLib, setBufferMode } from "../src/simple/config.ts";
import { readTags } from "../src/simple/index.ts";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

afterEach(() => {
  vi.restoreAllMocks();
  setBufferMode(false);
});

describe("the start of the Simple API", () => {
  for (const bufferMode of [false, true]) {
    it(`happens once for calls at the same time (buffer mode ${bufferMode})`, async () => {
      setBufferMode(bufferMode);
      const initialize = vi.spyOn(TagLib, "initialize");
      const files = Array.from({ length: 6 }, () => readTags(FIXTURE_PATH.mp3));
      await Promise.all(files);
      await readTags(FIXTURE_PATH.mp3);
      expect(initialize).toHaveBeenCalledTimes(1);
    });
  }

  it("is tried anew after it failed", async () => {
    setBufferMode(false);
    const initialize = vi
      .spyOn(TagLib, "initialize")
      .mockRejectedValueOnce(new Error("no Wasm file"));
    const first = [getTagLib(), getTagLib()];
    const outcomes = await Promise.allSettled(first);
    expect(outcomes.map(({ status }) => status)).toStrictEqual([
      "rejected",
      "rejected",
    ]);
    expect(await getTagLib()).toBeInstanceOf(TagLib);
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it("is a new one after setBufferMode(), also when the old one was not finished", async () => {
    setBufferMode(false);
    const before = getTagLib();
    setBufferMode(true);
    const after = getTagLib();
    expect(await after).not.toBe(await before);
    expect(await getTagLib()).toBe(await after);
  });

  it("does not forget the new one when the old one fails", async () => {
    setBufferMode(false);
    vi.spyOn(TagLib, "initialize").mockRejectedValueOnce(new Error("late"));
    const before = getTagLib();
    setBufferMode(true);
    const after = getTagLib();
    await expect(before).rejects.toThrow("late");
    expect(await getTagLib()).toBe(await after);
  });
});
