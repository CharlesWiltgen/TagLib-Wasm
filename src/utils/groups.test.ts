import { describe, expect, it } from "vite-plus/test";
import {
  editTagsBatch,
  readTagsBatch,
  writeTagsBatch,
} from "../simple/index.ts";
import { expectRejects } from "../../tests/_assert-helpers.ts";
import { inGroups } from "./groups.ts";

describe("inGroups", () => {
  it("divides a list, in order", () => {
    expect([
      inGroups([1, 2, 3, 4, 5], 2),
      inGroups([1, 2, 3], 1.9),
      inGroups([1, 2, 3], Infinity),
      inGroups([1, 2, 3, 4, 5]),
      inGroups([], 2),
    ]).toStrictEqual([
      [[1, 2], [3, 4], [5]],
      [[1], [2], [3]],
      [[1, 2, 3]],
      [[1, 2, 3, 4], [5]],
      [],
    ]);
  });

  it.each([NaN, 0, -1, 0.5])(
    "refuses %d, with which a batch did nothing or never ended",
    async (concurrency) => {
      const options = { concurrency };
      const batches = [
        () => writeTagsBatch([{ path: "a.mp3", tags: {} }], options),
        () => editTagsBatch(["a.mp3"], () => {}, options),
        () => readTagsBatch(["a.mp3"], options),
      ];
      for (const batch of batches) {
        await expectRejects(batch, "INVALID_ARGUMENT", "1 or more");
      }
    },
  );
});
