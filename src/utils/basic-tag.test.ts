import { describe, expect, it } from "vite-plus/test";
import {
  basicTagEdit,
  basicTagFromProperties,
  basicTagRawEdit,
} from "./basic-tag.ts";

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

  it("falls back to the legacy TRACKNUM only without a TRACKNUMBER", () => {
    expect([
      basicTagFromProperties({ TRACKNUM: ["7"] }).track,
      basicTagFromProperties({ TRACKNUMBER: ["9"], TRACKNUM: ["7"] }).track,
    ]).toStrictEqual([7, 9]);
  });

  it("reads the whole leading number of a year (setYear(12345) round-trips)", () => {
    expect(basicTagFromProperties({ DATE: ["12345"] }).year).toBe(12345);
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
  // Year and track edits also remove the field's legacy Xiph copy (YEAR,
  // TRACKNUM): every representation of an updated field is updated.
  it.each([
    ["title", "T", { TITLE: ["T"] }],
    ["comment", "C", { COMMENT: ["C"] }],
    ["genre", "", { GENRE: [] }],
    ["year", 2025, { DATE: ["2025"], YEAR: [] }],
    ["year", 0, { DATE: [], YEAR: [] }],
    ["track", 7, { TRACKNUMBER: ["7"], TRACKNUM: [] }],
    ["track", 0, { TRACKNUMBER: [], TRACKNUM: [] }],
  ] as const)("edits %s = %j as %j", (field, value, expected) => {
    expect(basicTagEdit(field, value)).toStrictEqual(expected);
  });
});

describe("basicTagRawEdit", () => {
  it.each([
    ["year", "1975-10-31", { DATE: ["1975-10-31"], YEAR: [] }],
    ["year", "", { DATE: [], YEAR: [] }],
    ["track", "3/12", { TRACKNUMBER: ["3/12"], TRACKNUM: [] }],
  ] as const)("edits %s = %j as %j", (field, raw, expected) => {
    expect(basicTagRawEdit(field, raw)).toStrictEqual(expected);
  });
});
