import { describe, expect, it } from "vite-plus/test";
import {
  basicTagDate,
  basicTagDateEdit,
  basicTagEdit,
  basicTagFromProperties,
  basicTagRawEdit,
  basicTagTrackEdit,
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

  it("reads a year from a date that starts with one, and from no part of one", () => {
    const dates = ["1999-02", "19751031", " 1999", "99", "99 "];
    const none = ["199?", "19xx", "1 99", "7-1-1999", "c1999", ""];
    const year = (date: string) =>
      basicTagFromProperties({ DATE: [date] }).year;
    expect([dates.map(year), none.map(year)]).toStrictEqual([
      [1999, 1975, 1999, 99, 99],
      none.map(() => 0),
    ]);
  });

  it("joins multiple values the way TagLib's typed getters do", () => {
    expect(
      basicTagFromProperties({ ARTIST: ["A1", "A2"], TITLE: [] }),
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

  // A year is at most four digits, as TagLib's ID3v2, INFO and ID3v1 years
  // are: the compact date "20250501" is 2025, not a year twenty million.
  it("reads a year as its leading digits, at most four", () => {
    expect([
      basicTagFromProperties({ DATE: ["1986-03-25"] }).year,
      basicTagFromProperties({ DATE: ["20250501"] }).year,
      basicTagFromProperties({ DATE: ["123456789012"] }).year,
      basicTagFromProperties({ DATE: ["986"] }).year,
    ]).toStrictEqual([1986, 2025, 1234, 986]);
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
    const current = {
      TITLE: ["old"],
      COMMENT: ["old"],
      GENRE: ["old"],
      DATE: ["1999"],
      TRACKNUMBER: ["9"],
    };
    expect(basicTagEdit(field, value, current)).toStrictEqual(expected);
  });

  // The read joins and narrows, so writing it back would merge values or
  // narrow the stored date or track. It goes as it is stored, which is no edit
  // (ADR-012); a legacy YEAR standing in for DATE is left alone.
  it.each([
    ["title", "T1 / T2", { TITLE: ["T1", "T2"] }],
    ["year", 1986, { DATE: ["1986-03-25"] }],
    ["track", 0, { TRACKNUMBER: ["A1"] }],
    ["track", 3, { TRACKNUMBER: ["3/12"] }],
    ["track", 3, { TRACKNUMBER: ["03"] }],
  ] as const)(
    "writing back %s = %j over %j hands on what is stored",
    (field, value, current) => {
      expect(basicTagEdit(field, value, current)).toStrictEqual(current);
    },
  );

  // Handing on what is stored lets the native layer copy an ID3v1-only value
  // into ID3v2 (main's "writing back an ID3v1-only title"). It names the main key only: a differing legacy YEAR or TRACKNUM is a
  // value the read never showed, and stays.
  it("writes back a value the read did not change", () => {
    expect([
      basicTagEdit("title", "Song", { TITLE: ["Song"] }),
      basicTagEdit("year", 2001, { DATE: ["2001"], YEAR: ["1986"] }),
      basicTagEdit("track", 3, { TRACKNUMBER: ["3"], TRACKNUM: ["9"] }),
      basicTagEdit("genre", "", {}),
      basicTagEdit("year", 1986, { YEAR: ["1986"] }),
      basicTagDateEdit("2001", { DATE: ["2001"], YEAR: ["1986"] }),
    ]).toStrictEqual([
      { TITLE: ["Song"] },
      { DATE: ["2001"] },
      { TRACKNUMBER: ["3"] },
      {},
      {},
      { DATE: ["2001"] },
    ]);
  });
});

describe("basicTagTrackEdit", () => {
  it.each([
    [{}, 7, undefined, { TRACKNUMBER: ["7"], TRACKNUM: [] }],
    [{}, 5, 11, { TRACKNUMBER: ["5/11"], TRACKNUM: [] }],
    [{}, 5, 0, { TRACKNUMBER: ["5"], TRACKNUM: [], TRACKTOTAL: [] }],
    [{ TRACKNUMBER: ["9"] }, 0, 11, { TRACKNUMBER: [], TRACKNUM: [] }],
    [{ TRACKNUMBER: ["A1"] }, 0, undefined, { TRACKNUMBER: ["A1"] }],
    [{ TRACKNUMBER: ["3/12"] }, 3, 12, { TRACKNUMBER: ["3/12"], TRACKNUM: [] }],
  ] as const)(
    "over %j, setTrack(%j, %j) edits %j",
    (current, track, total, expected) => {
      expect(basicTagTrackEdit(current, track, total)).toStrictEqual(expected);
    },
  );
});

describe("basicTagDate", () => {
  it("reads DATE, else the legacy YEAR", () => {
    expect([
      basicTagDate({ DATE: ["1986-03-25"], YEAR: ["1999"] }),
      basicTagDate({ YEAR: ["1999"] }),
      basicTagDate({}),
    ]).toStrictEqual(["1986-03-25", "1999", undefined]);
  });

  it("hands on what is stored when setDate writes back the read date", () => {
    expect([
      basicTagDateEdit("1999", { YEAR: ["1999"] }),
      basicTagDateEdit("1986-03-25", { DATE: ["1986-03-25", "1987"] }),
      basicTagDateEdit("2001", { YEAR: ["1999"] }),
    ]).toStrictEqual([
      {},
      { DATE: ["1986-03-25", "1987"] },
      { DATE: ["2001"], YEAR: [] },
    ]);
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
