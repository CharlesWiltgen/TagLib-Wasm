/**
 * Section A of the frozen numeric component-write design (rev 3): the sidecar
 * pair intent — slots, seq grouping, operation mapping, intrinsic rejection,
 * alias-masked read overlay, typed narrowing, and the wire form.
 *
 * Pure functions only: no Wasm, no TagLib. The saved-byte contract lives in
 * tests/write-intent.test.ts.
 */

import { describe, expect, it } from "vite-plus/test";
import { MetadataError } from "../src/errors/classes.ts";
import {
  applyPairOverlay,
  createPairIntentState,
  pairIntentFromWire,
  pairIntentWire,
  pairUpdateFromEntries,
  pairValidationKind,
  stagePairOperation,
  validatePairIntent,
  type PairIntentState,
} from "../src/utils/pair-intent.ts";

function codeOf(error: unknown): string | undefined {
  expect(error).toBeInstanceOf(MetadataError);
  return (error as MetadataError).details?.code as string | undefined;
}

function staged(
  updates: Parameters<typeof stagePairOperation>[1][],
  kind: Parameters<typeof validatePairIntent>[1] = "separate",
): PairIntentState {
  let state = createPairIntentState();
  for (const update of updates) state = stagePairOperation(state, update, kind);
  return state;
}

describe("operation to slots", () => {
  it("maps a raw property write to the raw slot and a typed one to number", () => {
    const raw = pairUpdateFromEntries({ TRACKNUMBER: ["3/12"] });
    expect(raw.track?.raw).toStrictEqual(["3/12"]);
    expect(raw.track?.number).toBeUndefined();

    const typed = pairUpdateFromEntries({ track: ["5"] });
    expect(typed.track?.number).toStrictEqual(["5"]);
    expect(typed.track?.raw).toBeUndefined();
  });

  it("keeps the one-shot literal empty string and empty total as values", () => {
    const update = pairUpdateFromEntries({
      TRACKNUMBER: [""],
      TRACKTOTAL: [""],
    });
    expect(update.track).toStrictEqual({ raw: [""], total: [""] });
  });

  it("treats an empty list as the component clear", () => {
    let state = staged([{ track: { raw: ["3/12"], total: ["12"] } }]);
    state = stagePairOperation(
      state,
      pairUpdateFromEntries({ TRACKNUMBER: [] }),
    );
    expect(state.track.number).toStrictEqual({ state: "clear", seq: 2 });
    expect(state.track.raw).toStrictEqual({ state: "absent" });
    expect(state.track.total).toStrictEqual({ state: "clear", seq: 2 });
  });

  it("lets a total supplied by the same operation survive a numerator clear", () => {
    const state = staged([
      pairUpdateFromEntries({ TRACKNUMBER: [], TRACKTOTAL: ["12"] }),
    ]);
    expect(state.track.number).toStrictEqual({ state: "clear", seq: 1 });
    expect(state.track.total).toStrictEqual({
      state: "values",
      values: ["12"],
      seq: 1,
    });
  });

  it("groups same-operation assignments under one seq and increments later", () => {
    let state = staged([{ track: { number: ["5"], total: ["12"] } }]);
    expect(state.track.number).toStrictEqual({
      state: "values",
      values: ["5"],
      seq: 1,
    });
    expect(state.track.total).toStrictEqual({
      state: "values",
      values: ["12"],
      seq: 1,
    });
    state = stagePairOperation(state, { track: { total: ["15"] } }, "separate");
    expect(state.track.total).toStrictEqual({
      state: "values",
      values: ["15"],
      seq: 2,
    });
    expect(state.track.number).toStrictEqual({
      state: "values",
      values: ["5"],
      seq: 1,
    });
  });

  it("replaces a raw numerator with a later typed one and vice versa", () => {
    let state = staged([{ track: { raw: ["3/12"] } }]);
    state = stagePairOperation(state, { track: { number: ["5"] } }, "separate");
    expect(state.track.raw).toStrictEqual({ state: "absent" });
    expect(state.track.number).toStrictEqual({
      state: "values",
      values: ["5"],
      seq: 2,
    });
    state = stagePairOperation(state, { track: { raw: ["7"] } }, "separate");
    expect(state.track.number).toStrictEqual({ state: "absent" });
    expect(state.track.raw).toStrictEqual({
      state: "values",
      values: ["7"],
      seq: 3,
    });
  });

  it("records a family clear as an explicit number+total removal", () => {
    const state = staged([{ track: { familyClear: true } }]);
    expect(state.track.number).toStrictEqual({ state: "clear", seq: 1 });
    expect(state.track.total).toStrictEqual({ state: "clear", seq: 1 });
    expect(state.track.raw).toStrictEqual({ state: "absent" });
  });

  it("preserves exact caller lists, duplicates and leading zeroes", () => {
    const state = staged([
      { track: { raw: ["03/012", "03/012", "Side A"] } },
      { disc: { number: ["0"], total: ["0"] } },
    ]);
    expect(state.track.raw).toStrictEqual({
      state: "values",
      values: ["03/012", "03/012", "Side A"],
      seq: 1,
    });
    expect(state.disc.number).toStrictEqual({
      state: "values",
      values: ["0"],
      seq: 1,
    });
  });

  it("honours canonical-over-alias and last-equal-rank precedence", () => {
    const first = pairUpdateFromEntries({
      TOTALTRACKS: ["11"],
      TRACKTOTAL: ["12"],
    });
    expect(first.track?.total).toStrictEqual(["12"]);
    const last = pairUpdateFromEntries({
      TRACKTOTAL: ["12"],
      TOTALTRACKS: ["11"],
    });
    expect(last.track?.total).toStrictEqual(["12"]);
    const equal = pairUpdateFromEntries({
      TOTALTRACKS: ["11"],
      TRACKTOTAL: ["12"],
      totalTracks: ["13"],
    });
    // totalTracks normalizes to the canonical TRACKTOTAL: last equal rank wins.
    expect(equal.track?.total).toStrictEqual(["13"]);
  });
});

describe("intrinsic rejection", () => {
  const mp4 = (values: string[], slot: "raw" | "number" | "total" = "raw") => {
    const update =
      slot === "total"
        ? { track: { total: values } }
        : { track: { raw: values } };
    return () => staged([update], "mp4");
  };

  it("accepts the MP4 integer grammar and leading zeroes", () => {
    for (const value of ["0", "03/012", "32767", "5/10", "003"]) {
      expect(mp4([value])).not.toThrow();
    }
  });

  it("rejects malformed MP4 pairs and out-of-range components", () => {
    for (const value of [
      "",
      "A1",
      "3/",
      "/12",
      "3/12/4",
      " 5",
      "-1",
      "32768",
      "65535",
      "3.5",
    ]) {
      let error: unknown;
      try {
        mp4([value])();
      } catch (caught) {
        error = caught;
      }
      expect(codeOf(error), `"${value}"`).toStrictEqual("INVALID_INPUT");
    }
  });

  it("rejects multiple MP4 values as ambiguous", () => {
    expect(codeOf(catchOf(mp4(["1", "2"])))).toStrictEqual("AMBIGUOUS_VALUE");
    expect(codeOf(catchOf(mp4(["1", "2"], "total")))).toStrictEqual(
      "AMBIGUOUS_VALUE",
    );
  });

  it("rejects a folding-primary total list and total-plus-multi numerator", () => {
    expect(
      codeOf(
        catchOf(() => staged([{ track: { total: ["12", "15"] } }], "folding")),
      ),
    ).toStrictEqual("AMBIGUOUS_VALUE");
    expect(
      codeOf(
        catchOf(() =>
          staged([{ track: { number: ["1", "2"], total: ["15"] } }], "folding"),
        ),
      ),
    ).toStrictEqual("AMBIGUOUS_VALUE");
    expect(
      codeOf(
        catchOf(() =>
          staged(
            [{ track: { raw: ["1/8", "2/9"], total: ["15"] } }],
            "folding",
          ),
        ),
      ),
    ).toStrictEqual("AMBIGUOUS_VALUE");
  });

  it("allows a total clear with a multi-value numerator on a folding primary", () => {
    const state = staged(
      [{ track: { number: ["1", "2"], totalClear: true } }],
      "folding",
    );
    expect(state.track.total).toStrictEqual({ state: "clear", seq: 1 });
  });

  it("re-evaluates the accumulated intent, including an earlier total", () => {
    // A total CLEAR is the allowed multi-numerator case.
    const cleared = staged([{ track: { totalClear: true } }], "folding");
    expect(() =>
      stagePairOperation(cleared, { track: { number: ["1", "2"] } }, "folding"),
    ).not.toThrow();
    // A total VALUE staged earlier already makes a later multi numerator
    // ambiguous: the accumulated intent is re-evaluated after every operation.
    const valued = staged([{ track: { total: ["15"] } }], "folding");
    expect(() =>
      stagePairOperation(valued, { track: { number: ["1", "2"] } }, "folding"),
    ).toThrow(MetadataError);
    // And the multi numerator first, total value later, is the same rejection.
    expect(() =>
      stagePairOperation(
        stagePairOperation(
          createPairIntentState(),
          { track: { number: ["1", "2"] } },
          "folding",
        ),
        { track: { total: ["15"] } },
        "folding",
      ),
    ).toThrow(MetadataError);
  });

  it("performs no intrinsic pair check on separate-field owners", () => {
    expect(() =>
      staged([{ track: { total: ["12", "15"] } }], "separate"),
    ).not.toThrow();
  });

  it("classifies formats without a second format classifier", () => {
    expect(pairValidationKind("MP4")).toStrictEqual("mp4");
    expect(pairValidationKind("M4A")).toStrictEqual("mp4");
    for (const format of ["MP3", "AAC", "TTA", "DSF", "DSDIFF"]) {
      expect(pairValidationKind(format), format).toStrictEqual("folding");
    }
    for (const format of [
      "FLAC",
      "OGG",
      "WAV",
      "AIFF",
      "APE",
      "ASF",
      "MATROSKA",
    ]) {
      expect(pairValidationKind(format), format).toStrictEqual("separate");
    }
  });

  it("does not mutate the input state on rejection", () => {
    const before = staged([{ track: { total: ["15"] } }], "folding");
    const snapshot = JSON.stringify(before);
    expect(() =>
      stagePairOperation(before, { track: { number: ["1", "2"] } }, "folding"),
    ).toThrow(MetadataError); // the earlier total value makes it ambiguous
    expect(() =>
      stagePairOperation(before, { track: { total: ["1", "2"] } }, "folding"),
    ).toThrow(MetadataError);
    expect(JSON.stringify(before)).toStrictEqual(snapshot);
  });
});

function catchOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("staged read overlay", () => {
  const seed = (): Record<string, unknown> => ({
    trackNumber: ["3/12"],
    track: 3,
    totalTracks: ["12"],
    TOTALTRACKS: ["12"],
    TRACKNUM: ["3"],
    discNumber: ["1/2"],
    disc: 1,
    lyrics: ["la"],
  });

  it("shows the staged number without folding a denominator", () => {
    const state = staged([{ track: { number: ["5"] } }]);
    const next = applyPairOverlay(seed(), state);
    expect(next.trackNumber).toStrictEqual(["5"]);
    expect(next.track).toStrictEqual(5);
    // The overlay does not add a total or touch the on-disk one.
    expect(next.totalTracks).toStrictEqual(["12"]);
    // Untouched fields and families survive.
    expect(next.discNumber).toStrictEqual(["1/2"]);
    expect(next.lyrics).toStrictEqual(["la"]);
  });

  it("masks every alias spelling on a clear and drops the numeric mirror", () => {
    const state = staged([{ track: { familyClear: true } }]);
    const next = applyPairOverlay(seed(), state);
    expect(next.trackNumber).toBeUndefined();
    expect(next.track).toBeUndefined();
    expect(next.totalTracks).toBeUndefined();
    expect(next.TOTALTRACKS).toBeUndefined();
    expect(next.TRACKNUM).toBeUndefined();
    expect(next.discNumber).toStrictEqual(["1/2"]);
  });

  it("overlays a total without hiding the existing numerator", () => {
    const state = staged([{ track: { total: ["15"] } }]);
    const next = applyPairOverlay(seed(), state);
    expect(next.totalTracks).toStrictEqual(["15"]);
    expect(next.trackNumber).toStrictEqual(["3/12"]);
    expect(next.track).toStrictEqual(3);
  });

  it("echoes literal empty values and clears only on clear", () => {
    const literal = applyPairOverlay(
      seed(),
      staged([{ track: { raw: [""] } }]),
    );
    expect(literal.trackNumber).toStrictEqual([""]);
    expect(literal.track).toBeUndefined();
    const cleared = applyPairOverlay(
      seed(),
      staged([{ track: { total: [""] } }]),
    );
    expect(cleared.totalTracks).toStrictEqual([""]);
  });

  it("narrows an unparseable number to no mirror (tag() reports 0)", () => {
    const next = applyPairOverlay(
      seed(),
      staged([{ track: { number: ["A1"] } }]),
    );
    expect(next.trackNumber).toStrictEqual(["A1"]);
    expect(next.track).toBeUndefined();
  });

  it("leaves an untouched family byte-identical", () => {
    const initial = seed();
    expect(
      applyPairOverlay(initial, staged([{ disc: { total: ["3"] } }])),
    ).toStrictEqual({
      ...initial,
      totalDiscs: ["3"],
    });
  });
});

describe("wire form", () => {
  it("serializes one entry per non-absent slot in fixed order", () => {
    const state = staged([
      { disc: { number: ["2"], total: ["3"] } },
      { track: { raw: ["1/8"] } },
      { track: { total: ["9"] } },
    ]);
    expect(pairIntentWire(state)).toStrictEqual([
      { family: "track", slot: "raw", values: ["1/8"], remove: false, seq: 1 },
      { family: "track", slot: "total", values: ["9"], remove: false, seq: 2 },
      { family: "disc", slot: "number", values: ["2"], remove: false, seq: 1 },
      { family: "disc", slot: "total", values: ["3"], remove: false, seq: 1 },
    ]);
  });

  it("encodes a clear with an empty value list and remove true", () => {
    const wire = pairIntentWire(staged([{ track: { familyClear: true } }]));
    expect(wire).toStrictEqual([
      { family: "track", slot: "number", values: [], remove: true, seq: 1 },
      { family: "track", slot: "total", values: [], remove: true, seq: 1 },
    ]);
  });

  it("round-trips through the wire and advances seq beyond the max", () => {
    const before = staged([
      { track: { number: ["3"], total: ["12"] } },
      { track: { number: ["5"] } },
    ]);
    const after = pairIntentFromWire(pairIntentWire(before));
    expect(after).toStrictEqual(before);
    const advanced = stagePairOperation(
      after,
      { track: { total: ["15"] } },
      "separate",
    );
    expect(advanced.track.total).toStrictEqual({
      state: "values",
      values: ["15"],
      seq: 3,
    });
  });
});
