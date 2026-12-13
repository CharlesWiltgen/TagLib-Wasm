/**
 * The shared atom-edit log and property-write drops (ADR-010 decisions 4, 6).
 *
 * These are pure unit tests over the planner state both live backends share;
 * the user-visible write and read behaviour is asserted by the cross-backend
 * MP4 suite (tests/mp4-items.test.ts).
 */

import { describe, expect, it } from "vite-plus/test";
import {
  propertyWriteDrops,
  withAtomEdit,
  type AtomEdit,
  type AtomEditLog,
} from "./mp4-atom-edits.ts";

const FREEFORM = "----:com.apple.iTunes:";
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

function textEdit(key: string, ...values: string[]): AtomEdit {
  return { key, type: 1, values: values.map(encode) };
}

function typedEdit(key: string, type: number, values: Uint8Array[]): AtomEdit {
  return { key, type, values };
}

const removal = (key: string, type = 0): AtomEdit => ({
  key,
  type,
  values: [],
});

function logOf(...edits: AtomEdit[]): AtomEditLog {
  return new Map(edits.map((edit) => [edit.key, edit]));
}

describe("the atom-edit log", () => {
  it("replaces an entry in place and moves it to the end", () => {
    const first = textEdit("a", "1");
    const second = textEdit("b", "2");
    const replaced = textEdit("a", "3");
    const log = withAtomEdit(
      withAtomEdit(withAtomEdit(new Map(), first), second),
      replaced,
    );
    expect([...log.keys()]).toStrictEqual(["b", "a"]);
    expect(log.get("a")).toStrictEqual(replaced);
  });

  it("never mutates the log it was given", () => {
    const base: AtomEditLog = new Map([["a", textEdit("a", "1")]]);
    const next = withAtomEdit(base, textEdit("b", "2"));
    expect([...base.keys()]).toStrictEqual(["a"]);
    expect([...next.keys()]).toStrictEqual(["a", "b"]);
  });

  it("keeps a removal as an entry (it must be replayed)", () => {
    const log = withAtomEdit(new Map(), removal(`${FREEFORM}UPC`, 1));
    expect(log.get(`${FREEFORM}UPC`)?.values).toStrictEqual([]);
  });

  it("answers undefined for an atom the log does not name", () => {
    expect(new Map().get("trkn")).toBeUndefined();
  });
});

describe("propertyWriteDrops: rule (a), text owners of a written field", () => {
  const TITLE = `${FREEFORM}TITLE`;

  it("replaces the standard atom a non-empty write supersedes", () => {
    const log = logOf(textEdit("©nam", "Pending"));
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["title"] },
      new Map(),
      { title: ["New"] },
    );
    expect([...drops.replaced]).toStrictEqual(["©nam"]);
    // The write re-creates ©nam, so the deletion overlay must keep it.
    expect([...drops.deleted]).toStrictEqual([]);
  });

  it("keeps an unowned twin of a standard atom on a non-empty write", () => {
    const log = logOf(textEdit(TITLE, "Twin"));
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["title"] },
      new Map(),
      { title: ["New"] },
    );
    expect([...drops.replaced]).toStrictEqual([]);
    expect([...drops.deleted]).toStrictEqual([]);
  });

  it("drops the twin when the write clears the field with []", () => {
    const log = logOf(textEdit(TITLE, "Twin"));
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["title"] },
      new Map(),
      { title: [] },
    );
    expect([...drops.replaced]).toStrictEqual([TITLE]);
    expect([...drops.deleted]).toStrictEqual([TITLE]);
  });

  it("drops the twin when the listed field is absent from the write", () => {
    const log = logOf(textEdit(TITLE, "Twin"));
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["title"] },
      new Map(),
      {},
    );
    expect([...drops.replaced]).toStrictEqual([TITLE]);
    expect([...drops.deleted]).toStrictEqual([TITLE]);
  });

  it('does not treat [""] as a clear', () => {
    const log = logOf(textEdit(TITLE, "Twin"));
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["title"] },
      new Map(),
      { title: [""] },
    );
    expect([...drops.replaced]).toStrictEqual([]);
    expect([...drops.deleted]).toStrictEqual([]);
  });

  it("replaces every text spelling of a written field, deleting none", () => {
    const log = logOf(
      textEdit(`${FREEFORM}UPC`, "111"),
      textEdit(`${FREEFORM}EAN`, "222"),
      textEdit(`${FREEFORM}BARCODE`, "333"),
    );
    const types = new Map([
      [`${FREEFORM}UPC`, 1],
      [`${FREEFORM}EAN`, 1],
      [`${FREEFORM}BARCODE`, 1],
    ]);
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["barcode"] },
      types,
      { barcode: ["P"] },
    );
    const expected = [
      `${FREEFORM}UPC`,
      `${FREEFORM}EAN`,
      `${FREEFORM}BARCODE`,
    ].sort((a, b) => a.localeCompare(b));
    expect(
      [...drops.replaced].sort((a, b) => a.localeCompare(b)),
    ).toStrictEqual(expected);
    expect([...drops.deleted]).toStrictEqual([]);
  });

  it("a clear deletes the owned standard atom and its twin", () => {
    const log = logOf(textEdit("©nam", "Pending"), textEdit(TITLE, "Twin"));
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["title"] },
      new Map(),
      { title: [] },
    );
    const expected = ["©nam", TITLE].sort((a, b) => a.localeCompare(b));
    expect(
      [...drops.replaced].sort((a, b) => a.localeCompare(b)),
    ).toStrictEqual(expected);
    expect([...drops.deleted].sort((a, b) => a.localeCompare(b))).toStrictEqual(
      expected,
    );
  });

  it("leaves typed atoms untouched", () => {
    const log = logOf(
      typedEdit(`${FREEFORM}UPC`, 21, [new Uint8Array([1])]),
      typedEdit(`${FREEFORM}BARCODE`, 21, [new Uint8Array([2])]),
      typedEdit(`${FREEFORM}TITLE`, 21, [new Uint8Array([3])]),
    );
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["barcode", "title"] },
      new Map(),
      { barcode: [], title: [] },
    );
    expect([...drops.replaced]).toStrictEqual([]);
    expect([...drops.deleted]).toStrictEqual([]);
  });

  it("drops a text sibling but keeps a typed spelling of the same field", () => {
    const log = logOf(
      textEdit(`${FREEFORM}BARCODE`, "111"),
      typedEdit(`${FREEFORM}UPC`, 21, [new Uint8Array([1])]),
    );
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["barcode"] },
      new Map([[`${FREEFORM}UPC`, 21]]),
      { barcode: ["P"] },
    );
    expect([...drops.replaced]).toStrictEqual([`${FREEFORM}BARCODE`]);
    expect([...drops.deleted]).toStrictEqual([]);
  });

  it("keeps a typed twin of a standard-atom field under its property write", () => {
    // TagLib stores TITLE on ©nam, so a `title` write never targets this atom
    // (C1: it used to delete or rewrite the typed twin on WASI).
    const TITLE_TWIN = `${FREEFORM}TITLE`;
    const log = logOf(typedEdit(TITLE_TWIN, 21, [new Uint8Array([5])]));
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["title"] },
      new Map([[TITLE_TWIN, 21]]),
      { title: ["PT"] },
    );
    expect([...drops.replaced]).toStrictEqual([]);
    expect([...drops.deleted]).toStrictEqual([]);
  });

  it("replaces a typed freeform-only field under its own property write", () => {
    const BARCODE = `${FREEFORM}BARCODE`;
    const log = logOf(typedEdit(BARCODE, 21, [new Uint8Array([7])]));
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["barcode"] },
      new Map([[BARCODE, 21]]),
      { barcode: ["P"] },
    );
    expect([...drops.replaced]).toStrictEqual([BARCODE]);
    expect([...drops.deleted]).toStrictEqual([]);
  });

  it("uses the file's type for a removal's placeholder type", () => {
    const UPC = `${FREEFORM}UPC`;
    const log = logOf({ key: UPC, type: 0, values: [] });
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["barcode"] },
      new Map([[UPC, 1]]),
      { barcode: [] },
    );
    expect([...drops.replaced]).toStrictEqual([UPC]);
    expect([...drops.deleted]).toStrictEqual([UPC]);
  });

  it("drops a pair edit for a total-only write", () => {
    const log = logOf(textEdit("trkn", "5/10"));
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["totalTracks"] },
      new Map(),
      { TRACKTOTAL: ["12"] },
    );
    expect([...drops.replaced]).toStrictEqual(["trkn"]);
    expect([...drops.deleted]).toStrictEqual([]);
  });

  it("matches mixed-case Mood atoms, not a foreign mean", () => {
    const MOOD = `${FREEFORM}Mood`;
    const log = logOf(
      textEdit(MOOD, "happy"),
      textEdit("----:com.foo:Mood", "foreign"),
    );
    const drops = propertyWriteDrops(
      log,
      { kind: "propertyMap", fields: ["mood"] },
      new Map(),
      { mood: ["sad"] },
    );
    expect([...drops.replaced]).toStrictEqual([MOOD]);
    expect([...drops.deleted]).toStrictEqual([]);
  });

  it("drops the named advisory and total atoms", () => {
    const log = logOf(
      textEdit(`${FREEFORM}ITUNESADVISORY`, "2"),
      textEdit(`${FREEFORM}TRACKTOTAL`, "12"),
      textEdit(`${FREEFORM}DISCTOTAL`, "2"),
    );
    expect([
      ...propertyWriteDrops(
        log,
        { kind: "propertyMap", fields: ["itunesAdvisory"] },
        new Map(),
        { itunesAdvisory: ["1"] },
      ).replaced,
    ]).toStrictEqual([`${FREEFORM}ITUNESADVISORY`]);
    expect([
      ...propertyWriteDrops(
        log,
        { kind: "propertyMap", fields: ["totalTracks", "totalDiscs"] },
        new Map(),
        { TRACKTOTAL: ["12"], DISCTOTAL: ["2"] },
      ).replaced,
    ]).toStrictEqual([`${FREEFORM}TRACKTOTAL`, `${FREEFORM}DISCTOTAL`]);
  });
});

describe("propertyWriteDrops: write kinds", () => {
  const TITLE = `${FREEFORM}TITLE`;

  it("a typed setter applies rule (a) only", () => {
    // R8: the twin is not taglib-6ubi.22; a typed clear keeps it.
    const log = logOf(textEdit(TITLE, "Twin"), textEdit("©nam", "Pending"));
    const drops = propertyWriteDrops(
      log,
      { kind: "typedSetter", fields: ["title"] },
      new Map(),
      { title: [] },
    );
    expect([...drops.replaced]).toStrictEqual(["©nam"]);
    // The typed clear removes the native atom, so the read must hide it.
    expect([...drops.deleted]).toStrictEqual(["©nam"]);
  });

  it('a typed setter treats [""] as a clear', () => {
    const log = logOf(textEdit("©nam", "Pending"));
    const drops = propertyWriteDrops(
      log,
      { kind: "typedSetter", fields: ["title"] },
      new Map(),
      { title: [""] },
    );
    expect([...drops.replaced]).toStrictEqual(["©nam"]);
    expect([...drops.deleted]).toStrictEqual(["©nam"]);
  });

  it("a comment write is the full-map exception", () => {
    const COMMENT = `${FREEFORM}COMMENT`;
    const log = logOf(textEdit(COMMENT, "Twin"));
    const drops = propertyWriteDrops(
      log,
      { kind: "comment", fields: ["comment"] },
      new Map(),
      { comment: [] },
    );
    expect([...drops.replaced]).toStrictEqual([COMMENT]);
    expect([...drops.deleted]).toStrictEqual([COMMENT]);
  });
});

describe("propertyWriteDrops: pair atoms stay unless the number is cleared", () => {
  const PAIRS = [
    ["trkn", "trackNumber", "totalTracks"],
    ["disk", "discNumber", "totalDiscs"],
  ] as const;

  for (const [atom, number, total] of PAIRS) {
    const run = (outgoing: Record<string, readonly string[]>) =>
      propertyWriteDrops(
        logOf(textEdit(atom, atom === "trkn" ? "5/10" : "1/2")),
        { kind: "propertyMap", fields: Object.keys(outgoing) },
        new Map(),
        outgoing,
      );

    it(`${atom}: a total-only clear keeps it`, () => {
      const drops = run({ [total]: [] });
      expect([...drops.replaced]).toStrictEqual([atom]);
      expect([...drops.deleted]).toStrictEqual([]);
    });

    it(`${atom}: a cleared number with a total keeps it (0/12 fold)`, () => {
      expect([...run({ [number]: [], [total]: ["12"] }).deleted]).toStrictEqual(
        [],
      );
    });

    it(`${atom}: a written number with a cleared total keeps it`, () => {
      expect([...run({ [number]: ["5"], [total]: [] }).deleted]).toStrictEqual(
        [],
      );
    });

    it(`${atom}: a number-only clear deletes it`, () => {
      const drops = run({ [number]: [] });
      expect([...drops.replaced]).toStrictEqual([atom]);
      expect([...drops.deleted]).toStrictEqual([atom]);
    });

    it(`${atom}: clearing both deletes it`, () => {
      expect([...run({ [number]: [], [total]: [] }).deleted]).toStrictEqual([
        atom,
      ]);
    });
  }
});
