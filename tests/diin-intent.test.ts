/**
 * The DSDIFF DIIN write-intent policy (write-intent third review).
 *
 * DIIN carries one Latin-1 string per field. An unrepresentable write is
 * excluded from DIIN, and the policy that keeps the saved bytes identical on
 * both backends is "the last representable write wins": the record is updated
 * by every representable write/clear and replayed before the final value when
 * that final value is excluded.
 */

import { describe, expect, it } from "vite-plus/test";
import {
  deferredDiinWrites,
  isDiinRepresentable,
  recordDiinIntent,
} from "../src/utils/diin-intent.ts";

describe("DIIN representability", () => {
  it("accepts one Latin-1 string", () => {
    expect(isDiinRepresentable(["Nouveau"])).toBe(true);
    expect(isDiinRepresentable(["ÀÉÎÕÜ"])).toBe(true);
    expect(isDiinRepresentable([""])).toBe(true);
  });

  it("accepts an empty list as a clear", () => {
    expect(isDiinRepresentable([])).toBe(true);
  });

  it("rejects a non-Latin-1 character or an embedded NUL", () => {
    expect(isDiinRepresentable(["ĀB"])).toBe(false);
    expect(isDiinRepresentable(["A\u0000B"])).toBe(false);
  });

  it("rejects a multi-value list", () => {
    expect(isDiinRepresentable(["A", "B"])).toBe(false);
  });
});

describe("DIIN last-representable record", () => {
  it("keeps the last representable write when a later value is excluded", () => {
    const intent = new Map<string, readonly string[] | null>();
    recordDiinIntent(intent, { title: ["Intermediate"] });
    recordDiinIntent(intent, { TITLE: ["ĀB"] });
    expect(intent.get("title")).toStrictEqual(["Intermediate"]);
  });

  it("lets a clear replace the record", () => {
    const intent = new Map<string, readonly string[] | null>();
    recordDiinIntent(intent, { title: ["Intermediate"] });
    recordDiinIntent(intent, { artist: ["Someone"] });
    recordDiinIntent(intent, { title: [] });
    expect(intent.get("title")).toBeNull();
    expect(intent.get("artist")).toStrictEqual(["Someone"]);
  });

  it("resolves wire and camel spellings to the same field", () => {
    const intent = new Map<string, readonly string[] | null>();
    recordDiinIntent(intent, { TITLE: ["Nouveau"], ARTIST: ["Quelqu'un"] });
    expect(intent.get("title")).toStrictEqual(["Nouveau"]);
    expect(intent.get("artist")).toStrictEqual(["Quelqu'un"]);
  });

  it("ignores fields DIIN does not carry", () => {
    const intent = new Map<string, readonly string[] | null>();
    recordDiinIntent(intent, { album: ["Record"] });
    expect(intent.size).toStrictEqual(0);
  });
});

describe("DIIN deferred replay", () => {
  /** The record shape a scalar `tag()` setter stages for one field. */
  const scalarWritten = (
    values: readonly string[] | null,
  ): Map<string, { scalar: { values: readonly string[] | null } }> =>
    new Map([["title", { scalar: { values } }]]);

  it("replays the record when the final written value is excluded", () => {
    const intent = new Map<string, readonly string[] | null>([
      ["title", ["Intermediate"]],
    ]);
    expect(deferredDiinWrites(intent, scalarWritten(["ĀB"]))).toStrictEqual([
      { key: "title", values: ["Intermediate"] },
    ]);
  });

  it("replays a clear when the final value is excluded", () => {
    const intent = new Map<string, readonly string[] | null>([["title", null]]);
    expect(deferredDiinWrites(intent, scalarWritten(["ĀB"]))).toStrictEqual([
      { key: "title", values: [] },
    ]);
  });

  it("does not replay when the final value reaches DIIN itself", () => {
    const intent = new Map<string, readonly string[] | null>([
      ["title", ["Intermediate"]],
    ]);
    expect(deferredDiinWrites(intent, scalarWritten(["Final"]))).toStrictEqual(
      [],
    );
    expect(deferredDiinWrites(intent, scalarWritten(null))).toStrictEqual([]);
  });

  it("does not replay a field with no representable write", () => {
    expect(
      deferredDiinWrites(
        new Map<string, readonly string[] | null>(),
        scalarWritten(["ĀB"]),
      ),
    ).toStrictEqual([]);
  });

  it("does not replay a property-map-only write", () => {
    const intent = new Map<string, readonly string[] | null>([
      ["title", ["Intermediate"]],
    ]);
    const written: ReadonlyMap<
      string,
      { scalar?: { values: readonly string[] | null } }
    > = new Map([["title", {}]]);
    expect(deferredDiinWrites(intent, written)).toStrictEqual([]);
  });
});
