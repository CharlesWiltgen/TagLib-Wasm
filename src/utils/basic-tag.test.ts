import { describe, expect, it } from "vite-plus/test";
import { basicTagEdit, basicTagFromProperties } from "./basic-tag.ts";

describe("basicTagFromProperties", () => {
  it("reads each scalar from its property key", () => {
    expect(
      basicTagFromProperties({
        TITLE: ["T"],
        ARTIST: ["A"],
        ALBUM: ["Al"],
        COMMENT: ["C"],
        GENRE: ["G"],
        DATE: ["2025-05-01"],
        TRACKNUMBER: ["5/12"],
      }),
    ).toStrictEqual({
      title: "T",
      artist: "A",
      album: "Al",
      comment: "C",
      genre: "G",
      year: 2025,
      track: 5,
    });
  });

  it("joins multiple values the way TagLib's typed getters do", () => {
    expect(
      basicTagFromProperties({ ARTIST: ["A1", "A2"], TITLE: [""] }),
    ).toStrictEqual({
      title: "",
      artist: "A1 / A2",
      album: "",
      comment: "",
      genre: "",
      year: 0,
      track: 0,
    });
  });

  it("reads a described comment as no comment", () => {
    expect(
      basicTagFromProperties({ "COMMENT:ITUNNORM": ["0000"] }).comment,
    ).toBe("");
  });

  it("falls back to the legacy YEAR only without a DATE", () => {
    expect([
      basicTagFromProperties({ YEAR: ["1999"] }).year,
      basicTagFromProperties({ DATE: ["2001"], YEAR: ["1999"] }).year,
    ]).toStrictEqual([1999, 2001]);
  });

  it("reads 0 for a year or track that does not start with a number", () => {
    expect([
      basicTagFromProperties({ DATE: ["unknown"] }).year,
      basicTagFromProperties({ TRACKNUMBER: ["A1"] }).track,
      basicTagFromProperties({ TRACKNUMBER: ["-3"] }).track,
    ]).toStrictEqual([0, 0, 0]);
  });
});

describe("basicTagEdit", () => {
  it.each([
    ["title", "T", { TITLE: ["T"] }],
    ["comment", "C", { COMMENT: ["C"] }],
    ["genre", "", { GENRE: [] }],
    ["year", 2025, { DATE: ["2025"] }],
    ["year", 0, { DATE: [] }],
    ["track", 7, { TRACKNUMBER: ["7"] }],
    ["track", 0, { TRACKNUMBER: [] }],
  ] as const)("edits %s = %j as %j", (field, value, expected) => {
    expect(basicTagEdit(field, value)).toStrictEqual(expected);
  });
});
