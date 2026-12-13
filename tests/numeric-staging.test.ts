/**
 * Write-intent staging for the RAW/numeric mirror pairs (write-intent Task 6).
 *
 * Two rules are pinned here, both pure functions — no Wasm, no TagLib:
 *
 *  - Only an EMPTY list is a clear. `[""]` is a literal empty value and
 *    `["", "2024"]` is a two-element list; neither may be collapsed into a
 *    deletion on the way to the wire.
 *  - A numeric clear stages the explicit empty list (`[]`) instead of deleting
 *    the key: deletion is the old implicit-clear channel, and once writes are
 *    deltas an absent key means "untouched", not "cleared".
 */

import { describe, expect, it } from "vite-plus/test";
import {
  DATE_MIRROR,
  stageNumericWrite,
  stageRawWrite,
  TRACK_MIRROR,
} from "../src/utils/mirror-fields.ts";
import { normalizeTagInput } from "../src/utils/tag-mapping-write.ts";
import {
  applyNumericPairOperation,
  type NumericPairOptions,
  storesCombinedPair,
} from "../src/utils/numeric-pair-intent.ts";

describe("stageRawWrite: only an empty list is a clear", () => {
  it("clears both keys for an empty list", () => {
    const target: Record<string, unknown> = {
      date: ["1975-10-31"],
      year: 1975,
    };
    stageRawWrite(target, DATE_MIRROR, []);
    expect(target).toStrictEqual({});
  });

  it("clears the pair's pending total with the numerator", () => {
    // A raw numerator clear owns the whole pair: a total left in the cache
    // would re-emit as "0/total" at save and re-create the field.
    const target: Record<string, unknown> = {
      trackNumber: ["3"],
      track: 3,
      totalTracks: ["12"],
    };
    stageRawWrite(target, TRACK_MIRROR, []);
    expect(target).toStrictEqual({});
  });

  it("keeps a literal empty value instead of clearing", () => {
    const target: Record<string, unknown> = {
      date: ["1975-10-31"],
      year: 1975,
    };
    stageRawWrite(target, DATE_MIRROR, [""]);
    expect(target).toStrictEqual({ date: [""] });
  });

  it("keeps a leading empty value and the rest of the list verbatim", () => {
    const target: Record<string, unknown> = {};
    stageRawWrite(target, DATE_MIRROR, ["", "2024"]);
    expect(target).toStrictEqual({ date: ["", "2024"] });
  });

  it("copies the list rather than aliasing the caller's array", () => {
    const target: Record<string, unknown> = {};
    const values = ["3/12"];
    stageRawWrite(target, TRACK_MIRROR, values);
    expect(target.trackNumber).toStrictEqual(["3/12"]);
    expect(target.trackNumber).not.toBe(values);
  });

  it("derives the mirror from the first value and drops a stale one", () => {
    const target: Record<string, unknown> = { trackNumber: ["7"], track: 7 };
    stageRawWrite(target, TRACK_MIRROR, ["03", "extra"]);
    expect(target).toStrictEqual({ trackNumber: ["03", "extra"], track: 3 });
    stageRawWrite(target, TRACK_MIRROR, ["A1"]);
    expect(target).toStrictEqual({ trackNumber: ["A1"] });
  });
});

describe("stageNumericWrite: a clear stages an explicit empty list", () => {
  it("stages a positive number as its raw decimal value and mirror", () => {
    const target: Record<string, unknown> = {};
    stageNumericWrite(target, TRACK_MIRROR, 7);
    expect(target).toStrictEqual({ track: 7, trackNumber: ["7"] });
  });

  it("stages zero as an explicit clear of the whole pair", () => {
    const target: Record<string, unknown> = {
      trackNumber: ["3/12"],
      track: 3,
      totalTracks: ["12"],
    };
    stageNumericWrite(target, TRACK_MIRROR, 0);
    expect(target).toStrictEqual({ trackNumber: [], totalTracks: [] });
  });

  it("keeps a pending total when setting a positive number", () => {
    const target: Record<string, unknown> = {
      trackNumber: ["3"],
      track: 3,
      totalTracks: ["12"],
    };
    stageNumericWrite(target, TRACK_MIRROR, 7);
    expect(target).toStrictEqual({
      track: 7,
      trackNumber: ["7"],
      totalTracks: ["12"],
    });
  });

  it("stages a negative value the same way", () => {
    const target: Record<string, unknown> = { date: ["2024"], year: 2024 };
    stageNumericWrite(target, DATE_MIRROR, -1);
    expect(target).toStrictEqual({ date: [] });
  });
});

/** Options for the shared pair reducer, with a fake visible read. */
function pairOptions(
  visible: Readonly<Record<string, string[]>> = {},
  overrides: Partial<NumericPairOptions> = {},
): NumericPairOptions {
  return {
    read: (field) => visible[field],
    foldsTotal: true,
    ...overrides,
  };
}

describe("numeric pair reducer: one shared intent pipeline", () => {
  it("rejects a total after a staged multi-numerator instead of collapsing", () => {
    const first = applyNumericPairOperation(
      new Map(),
      new Map([["trackNumber", ["1/12", "2/11"]]]),
      new Set(),
      pairOptions(),
    );
    expect(first.ambiguous).toBeUndefined();
    const second = applyNumericPairOperation(
      first.written,
      new Map([["totalTracks", ["15"]]]),
      new Set(),
      pairOptions(),
    );
    expect(
      second.ambiguous,
      "the total cannot pick one of the staged numerators",
    ).toStrictEqual("trackNumber");
  });

  it("rejects a multi-numerator and a total in the same operation", () => {
    const op = applyNumericPairOperation(
      new Map(),
      new Map([
        ["trackNumber", ["1", "2"]],
        ["totalTracks", ["15"]],
      ]),
      new Set(),
      pairOptions(),
    );
    expect(op.ambiguous).toStrictEqual("trackNumber");
  });

  it("rejects a multi-value total only where the pair folds", () => {
    const combined = applyNumericPairOperation(
      new Map(),
      new Map([["totalTracks", ["15", "16"]]]),
      new Set(),
      pairOptions(),
    );
    expect(combined.ambiguous).toStrictEqual("totalTracks");
    const separate = applyNumericPairOperation(
      new Map(),
      new Map([["totalTracks", ["15", "16"]]]),
      new Set(),
      pairOptions({}, { foldsTotal: false }),
    );
    expect(separate.ambiguous).toBeUndefined();
    expect(separate.delta).toStrictEqual(
      new Map([["totalTracks", ["15", "16"]]]),
    );
  });

  it("keeps a total the handle already wrote for a later bare number", () => {
    const total = applyNumericPairOperation(
      new Map(),
      new Map([["totalTracks", ["15"]]]),
      new Set(),
      pairOptions({ trackNumber: ["3/12"] }),
    );
    const number = applyNumericPairOperation(
      total.written,
      new Map([["trackNumber", ["5"]]]),
      new Set(),
      pairOptions({ trackNumber: ["3/15"] }),
    );
    expect(number.delta).toStrictEqual(
      new Map([
        ["trackNumber", ["5"]],
        ["totalTracks", ["15"]],
      ]),
    );
  });

  it("inherits the visible denominator when no total was written", () => {
    const op = applyNumericPairOperation(
      new Map(),
      new Map([["trackNumber", ["5"]]]),
      new Set(),
      pairOptions({ trackNumber: ["3/12"] }),
    );
    expect(op.delta).toStrictEqual(new Map([["trackNumber", ["5/12"]]]));
  });

  it("does not inherit a denominator after an explicit total clear", () => {
    const cleared = applyNumericPairOperation(
      new Map(),
      new Map([["totalTracks", []]]),
      new Set(),
      pairOptions({ trackNumber: ["3/12"] }),
    );
    const number = applyNumericPairOperation(
      cleared.written,
      new Map([["trackNumber", ["5"]]]),
      new Set(),
      pairOptions({ trackNumber: ["3/12"] }),
    );
    expect(number.delta).toStrictEqual(
      new Map([
        ["trackNumber", ["5"]],
        ["totalTracks", null],
      ]),
    );
  });

  it("replaces a staged raw pair's denominator with a later total", () => {
    const pair = applyNumericPairOperation(
      new Map(),
      new Map([["trackNumber", ["3/12"]]]),
      new Set(),
      pairOptions(),
    );
    const total = applyNumericPairOperation(
      pair.written,
      new Map([["totalTracks", ["15"]]]),
      new Set(),
      pairOptions(),
    );
    expect(total.delta).toStrictEqual(
      new Map([
        ["trackNumber", ["3"]],
        ["totalTracks", ["15"]],
      ]),
    );
  });

  it("treats a pending raw pair edit as resolving the visible conflict", () => {
    const op = applyNumericPairOperation(
      new Map(),
      new Map([["totalTracks", ["15"]]]),
      new Set(),
      pairOptions(
        { trackNumber: ["1/12", "2/11"] },
        { isRawPending: (frameId) => frameId === "TRCK" },
      ),
    );
    expect(op.ambiguous).toBeUndefined();
    expect(op.delta).toStrictEqual(new Map([["totalTracks", ["15"]]]));
  });

  it("knows which formats store the pair in one value", () => {
    expect(storesCombinedPair("MP3")).toBe(true);
    expect(storesCombinedPair("AAC")).toBe(true);
    expect(storesCombinedPair("FLAC")).toBe(false);
    expect(storesCombinedPair("OGG")).toBe(false);
  });
});

describe("one-shot TagInput keeps numeric/empty values literal", () => {
  // Decision (write-intent Task 6): `year: 0` and `track: 0` are VALUES ("0")
  // and `""` is a literal empty value — the one-shot bridge does not reinterpret
  // them as clears. A clear is the typed setter (`setYear(0)` / `setTrack(0)`)
  // or an explicit empty property list. Pinned so the distinction stays
  // deliberate rather than a side effect of stringification.
  it("keeps year 0 and track 0 as literal zero strings", () => {
    expect(normalizeTagInput({ year: 0, track: 0 })).toStrictEqual({
      date: ["0"],
      trackNumber: ["0"],
    });
  });

  it("keeps an empty string as a literal empty value", () => {
    expect(normalizeTagInput({ date: "", trackNumber: "" })).toStrictEqual({
      date: [""],
      trackNumber: [""],
    });
  });

  it("keeps a leading-empty date list verbatim", () => {
    expect(normalizeTagInput({ date: ["", "2024"] })).toStrictEqual({
      date: ["", "2024"],
    });
  });
});
