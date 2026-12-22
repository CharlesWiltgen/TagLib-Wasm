import { describe, expect, it } from "vite-plus/test";
import { createEditQueue } from "./save-destinations.ts";

const file = (ino: bigint) => ({
  kind: "existing" as const,
  identity: { dev: 1n, ino, size: 1, mtimeMs: 1, writes: 0 },
});

describe("createEditQueue", () => {
  it("runs the edits of one file in order, also behind a failed one, and another file's beside them", async () => {
    const note = createEditQueue();
    const log: string[] = [];
    const edit =
      (name: string, fails = false) =>
      async () => {
        log.push(`${name} starts`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        log.push(`${name} ends`);
        if (fails) throw new Error(name);
      };
    await Promise.allSettled([
      note(file(1n)).inTurn(edit("a", true)),
      note(file(1n)).inTurn(edit("b")),
      note(file(2n)).inTurn(edit("other")),
    ]);
    expect([
      log.filter((entry) => !entry.startsWith("other")),
      log.indexOf("other starts") < log.indexOf("a ends"),
    ]).toStrictEqual([["a starts", "a ends", "b starts", "b ends"], true]);
  });

  it("forgets a file once its last edit has ended or was given up", async () => {
    const lines: Parameters<typeof createEditQueue>[0] & {} = new Map();
    const note = createEditQueue(lines);
    const [first, givenUp, last] = [
      note(file(1n)),
      note(file(1n)),
      note(file(1n)),
    ];
    const known: number[] = [];
    await first.inTurn(async () => {});
    known.push(lines.size);
    givenUp[Symbol.dispose]();
    givenUp[Symbol.dispose]();
    known.push(lines.size);
    await expect(
      last.inTurn(async () => {
        throw new Error("fails");
      }),
    ).rejects.toThrow("fails");
    known.push(lines.size);
    expect(known).toStrictEqual([1, 1, 0]);
  });
});
