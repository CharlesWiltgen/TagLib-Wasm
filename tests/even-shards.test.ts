import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";
import { evenShard } from "../scripts/even-shards.ts";

const shards = (files: { name: string; size: number }[], count: number) =>
  Array.from({ length: count }, (_, index) =>
    evenShard(files, { index: index + 1, count }),
  );

const filesOf = fc.uniqueArray(
  fc.record({ name: fc.string(), size: fc.nat(200_000) }),
  { selector: (file) => file.name, maxLength: 60 },
);

describe("evenShard", () => {
  it("puts every file in exactly one shard, whatever order they are found in", async () => {
    await fc.assert(
      fc.property(filesOf, fc.integer({ min: 1, max: 5 }), (files, count) => {
        const names = shards(files, count)
          .flat()
          .map((file) => file.name);
        expect(names.sort()).toStrictEqual(files.map((f) => f.name).sort());
        // Each CI job works out the split by itself.
        expect(shards([...files].reverse(), count)).toStrictEqual(
          shards(files, count),
        );
      }),
      { numRuns: 1000 }, // High runs: a file in no shard is a test CI never runs
    );
  });

  it("evens out the sizes rather than the number of files", () => {
    const files = [90, 10, 30, 20, 30].map((size, i) => ({
      name: `${i}`,
      size,
    }));
    expect(
      shards(files, 2).map((shard) => shard.map((file) => file.size)),
    ).toStrictEqual([[90], [30, 30, 20, 10]]);
  });
});
