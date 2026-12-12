/**
 * The shared atom-edit log, property-write drops, pair materialization and the
 * overlaid read surface (ADR-010 decisions 4, 6 and 8).
 *
 * These are pure unit tests over snapshot-shaped records; Task 3 wires them to
 * the WASI handle. The taglib-6ubi.22 save-model fixes are asserted by the
 * cross-backend MP4 suite (tests/mp4-items.test.ts); the twin-only read
 * divergence remains out of scope here.
 */

import { describe, expect, it } from "vite-plus/test";
import type { RawMP4FreeformItem } from "../types/tags.ts";
import type { WasmFileHandle } from "../wasm.ts";
import { setPropertiesOnHandle } from "./audio-file-property-writes.ts";
import {
  getBasicTagData,
  getProperties,
  getProperty,
  setBasicTagData,
} from "../runtime/wasi-adapter/property-surface.ts";
import {
  getLyrics,
  materializeFields,
  overlayBasicTagData,
  overlayPropertySurface,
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

function freeform(
  name: string,
  value: string,
  type = 1,
  mean = "com.apple.iTunes",
): RawMP4FreeformItem {
  return { mean, name, type, value: encode(value) };
}

type ItemEntry = { value: string; property?: string };

function snapshot(parts: {
  items?: Record<string, ItemEntry>;
  freeform?: RawMP4FreeformItem[];
  props?: Record<string, unknown>;
}): Record<string, unknown> {
  const out: Record<string, unknown> = { ...parts.props };
  if (parts.items !== undefined) out._mp4Items = parts.items;
  if (parts.freeform !== undefined) out._mp4Freeform = parts.freeform;
  return out;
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

describe("materializeFields + the facade's total pairing", () => {
  /** A handle whose overlaid read feeds `setPropertiesOnHandle`'s pairing. */
  function pairingHandle(tagData: Record<string, unknown>) {
    let outgoing: Record<string, string[]> | undefined;
    const handle = {
      getProperty: (key: string) => getProperty(tagData, key),
      setProperties: (props: Record<string, string[]>) => {
        outgoing = props;
      },
      isMP4: () => true,
    } as unknown as WasmFileHandle;
    return { handle, outgoing: () => outgoing };
  }

  const data = () =>
    snapshot({
      items: { trkn: { value: "", property: "TRACKNUMBER" } },
      props: { trackNumber: ["5/10"], track: 5 },
    });

  it("a number-only write replaces the raw pair (7/0)", () => {
    const staged = materializeFields(data(), logOf(textEdit("trkn", "5/10")), [
      "trackNumber",
    ]);
    const { handle, outgoing } = pairingHandle(staged);
    setPropertiesOnHandle(handle, { trackNumber: ["7"] });
    const sent = outgoing();
    expect(sent?.["TRACKNUMBER"]).toStrictEqual(["7"]);
    expect(sent?.["TRACKTOTAL"]).toBeUndefined();
  });

  it("a total-only write pairs with the materialized numerator (5/12)", () => {
    // MP4's total-only write pairs with the ATOM's own numerator here; the
    // exact-atom log would otherwise fold the raw trkn edit into the written
    // fields and drop the new total.
    const staged = materializeFields(data(), logOf(textEdit("trkn", "5/10")), [
      "totalTracks",
    ]);
    const { handle, outgoing } = pairingHandle(staged);
    setPropertiesOnHandle(handle, { totalTracks: ["12"] });
    const sent = outgoing();
    expect(sent?.["TRACKNUMBER"]).toStrictEqual(["5"]);
    expect(sent?.["TRACKTOTAL"]).toStrictEqual(["12"]);
  });

  it("a removed pair leaves the total to fold to 0/12", () => {
    const staged = materializeFields(data(), logOf(removal("trkn")), [
      "totalTracks",
    ]);
    expect(staged.trackNumber).toBeUndefined();
    const { handle, outgoing } = pairingHandle(staged);
    setPropertiesOnHandle(handle, { totalTracks: ["12"] });
    const sent = outgoing();
    // The C++ int-pair fold defaults the absent numerator to 0.
    expect(sent?.["TRACKNUMBER"]).toBeUndefined();
    expect(sent?.["TRACKTOTAL"]).toStrictEqual(["12"]);
  });
});

describe("materializeFields: the raw pair only", () => {
  const pairData = () =>
    snapshot({
      items: { trkn: { value: "", property: "TRACKNUMBER" } },
      props: { trackNumber: ["5/10"], track: 5, totalTracks: ["12"] },
    });

  it("folds a pending pair edit into the raw pair", () => {
    const out = materializeFields(
      pairData(),
      logOf(textEdit("trkn", "07/09")),
      ["trackNumber"],
    );
    expect(out.trackNumber).toStrictEqual(["7/9"]);
    expect(out.track).toStrictEqual(7);
  });

  it("deletes the staged sibling total", () => {
    const out = materializeFields(pairData(), logOf(textEdit("trkn", "5/10")), [
      "totalTracks",
    ]);
    expect(out.trackNumber).toStrictEqual(["5/10"]);
    expect(out.totalTracks).toBeUndefined();
  });

  it("writes only the raw pair, never a total", () => {
    const out = materializeFields(pairData(), logOf(textEdit("trkn", "5/10")), [
      "trackNumber",
      "totalTracks",
    ]);
    expect(out.trackNumber).toStrictEqual(["5/10"]);
    expect(out.totalTracks).toBeUndefined();
  });

  it("a pending removal deletes the raw value, its mirror and the total", () => {
    const out = materializeFields(pairData(), logOf(removal("trkn")), [
      "totalTracks",
    ]);
    expect(out.trackNumber).toBeUndefined();
    expect(out.track).toBeUndefined();
    expect(out.totalTracks).toBeUndefined();
  });

  it("handles the disc pair too", () => {
    const data = snapshot({
      items: { disk: { value: "", property: "DISCNUMBER" } },
      props: { discNumber: ["1/2"], totalDiscs: ["9"] },
    });
    const out = materializeFields(data, logOf(textEdit("disk", "3/4")), [
      "discNumber",
    ]);
    expect(out.discNumber).toStrictEqual(["3/4"]);
    expect(out.totalDiscs).toBeUndefined();
  });

  it("leaves typed atoms and other fields alone", () => {
    const data = snapshot({
      props: { title: ["Old"], barcode: ["111"] },
      freeform: [freeform("UPC", "111")],
    });
    const log = logOf(typedEdit(`${FREEFORM}UPC`, 21, [new Uint8Array([1])]));
    expect(materializeFields(data, log, ["title", "barcode"])).toStrictEqual(
      data,
    );
  });

  it("does nothing for a field with no pending pair edit", () => {
    const data = pairData();
    expect(
      materializeFields(data, logOf(textEdit("tmpo", "120")), ["title"]),
    ).toStrictEqual(data);
  });
});

describe("overlayPropertySurface", () => {
  it("reads a pending alias edit through its field when it is alone", () => {
    const data = snapshot({
      freeform: [freeform("UPC", "111")],
      props: { barcode: ["111"] },
    });
    const out = overlayPropertySurface(
      data,
      logOf(textEdit(`${FREEFORM}UPC`, "I")),
    );
    expect(getProperties(out)["BARCODE"]).toStrictEqual(["I"]);
  });

  it("lets the canonical spelling present in the file win", () => {
    const data = snapshot({
      freeform: [freeform("BARCODE", "111"), freeform("UPC", "222")],
      props: { barcode: ["111"] },
    });
    const out = overlayPropertySurface(
      data,
      logOf(textEdit(`${FREEFORM}UPC`, "I")),
    );
    expect(getProperties(out)["BARCODE"]).toStrictEqual(["111"]);
  });

  it("sets a field from a pending edit the snapshot does not have", () => {
    // The atom is created by the edit; it is not in _mp4Items yet.
    const data = snapshot({ props: {} });
    const out = overlayPropertySurface(data, logOf(textEdit("tmpo", "120")));
    expect(getProperty(out, "BPM")).toStrictEqual("120");
    const titled = overlayPropertySurface(data, logOf(textEdit("©nam", "New")));
    expect(getProperty(titled, "TITLE")).toStrictEqual("New");
  });

  it("renders a standard atom edit through its TagLib property", () => {
    const data = snapshot({
      items: { "©nam": { value: "Old", property: "TITLE" } },
      props: { title: ["Old"] },
    });
    const out = overlayPropertySurface(data, logOf(textEdit("©nam", "New")));
    expect(getProperties(out)["TITLE"]).toStrictEqual(["New"]);
  });

  it("infers a property-written standard atom a twin cannot explain", () => {
    // setProperties({title:["X"]}) updates the slot; _mp4Items gets an entry
    // only when Task 3 keeps existence in step, which is the documented
    // precondition. A pending twin with a different value must not win.
    const data = snapshot({ props: { title: ["X"] } });
    const out = overlayPropertySurface(
      data,
      logOf(textEdit(`${FREEFORM}TITLE`, "T")),
    );
    expect(getProperties(out)["TITLE"]).toStrictEqual(["X"]);
  });

  it("does not infer a standard atom from a slot a twin explains", () => {
    const data = snapshot({
      freeform: [freeform("TITLE", "Twin")],
      props: { title: ["Twin"] },
    });
    const out = overlayPropertySurface(
      data,
      logOf(textEdit(`${FREEFORM}TITLE`, "Edited")),
    );
    expect(getProperties(out)["TITLE"]).toStrictEqual(["Edited"]);
  });

  it("treats an all-empty property slot as an absent atom", () => {
    const log = logOf(textEdit(`${FREEFORM}TITLE`, "T"));
    for (const title of ["", [""]]) {
      const data = snapshot({ props: { title } });
      expect(
        getProperties(overlayPropertySurface(data, log))["TITLE"],
      ).toStrictEqual(["T"]);
      expect(
        getBasicTagData(overlayBasicTagData(data, log)).title,
      ).toStrictEqual("");
    }
  });

  it("lets an existing atom's empty slot suppress a twin", () => {
    const data = snapshot({
      items: { "©nam": { value: "", property: "TITLE" } },
      freeform: [freeform("TITLE", "Twin")],
      props: {},
    });
    const out = overlayPropertySurface(
      data,
      logOf(textEdit(`${FREEFORM}TITLE`, "Edited")),
    );
    expect(getProperties(out)["TITLE"]).toBeUndefined();
  });

  it("reads the property slot, not the stale atom entry", () => {
    const data = snapshot({
      items: { "©nam": { value: "Old", property: "TITLE" } },
      props: { title: ["New"] },
    });
    const out = overlayPropertySurface(
      data,
      logOf(textEdit(`${FREEFORM}TITLE`, "Twin")),
    );
    expect(getProperties(out)["TITLE"]).toStrictEqual(["New"]);
  });

  it("renders a pair edit as the raw pair and drops the staged total", () => {
    const data = snapshot({
      items: { trkn: { value: "", property: "TRACKNUMBER" } },
      props: { trackNumber: ["1/10"], track: 1, totalTracks: ["12"] },
    });
    const out = overlayPropertySurface(data, logOf(textEdit("trkn", "07/09")));
    expect(getProperty(out, "TRACKNUMBER")).toStrictEqual("7/9");
    expect(out.track).toStrictEqual(7);
    expect(out.totalTracks).toBeUndefined();
  });

  it("a pending removal falls back to a freeform twin, else is absent", () => {
    const withTwin = snapshot({
      items: { "©nam": { value: "Old", property: "TITLE" } },
      freeform: [freeform("TITLE", "Twin")],
      props: { title: ["Old"] },
    });
    expect(
      getProperties(overlayPropertySurface(withTwin, logOf(removal("©nam"))))[
        "TITLE"
      ],
    ).toStrictEqual(["Twin"]);
    const withoutTwin = snapshot({
      items: { "©nam": { value: "Old", property: "TITLE" } },
      props: { title: ["Old"] },
    });
    expect(
      getProperties(
        overlayPropertySurface(withoutTwin, logOf(removal("©nam"))),
      )["TITLE"],
    ).toBeUndefined();
  });

  it("a pending pair removal clears the raw value and the mirror", () => {
    const data = snapshot({
      items: { trkn: { value: "", property: "TRACKNUMBER" } },
      props: { trackNumber: ["5/10"], track: 5 },
    });
    const out = overlayPropertySurface(data, logOf(removal("trkn")));
    expect(getProperty(out, "TRACKNUMBER")).toStrictEqual("");
    expect(out.track).toBeUndefined();
  });

  it("re-derives the year mirror from a pending date edit", () => {
    const data = snapshot({
      items: { "©day": { value: "2020-01-02", property: "DATE" } },
      props: { date: ["2020-01-02"], year: 2020 },
    });
    const out = overlayPropertySurface(
      data,
      logOf(textEdit("©day", "2021-05")),
    );
    expect(getProperties(out)["DATE"]).toStrictEqual(["2021-05"]);
    expect(out.year).toStrictEqual(2021);
  });

  it("has no property form for a typed freeform edit", () => {
    const onlyTyped = snapshot({
      freeform: [freeform("UPC", "111")],
      props: { barcode: ["111"] },
    });
    const typed = overlayPropertySurface(
      onlyTyped,
      logOf(typedEdit(`${FREEFORM}UPC`, 21, [new Uint8Array([1])])),
    );
    expect(getProperties(typed)["BARCODE"]).toBeUndefined();

    const withCanonical = snapshot({
      freeform: [freeform("BARCODE", "111"), freeform("UPC", "222")],
      props: { barcode: ["111"] },
    });
    const survived = overlayPropertySurface(
      withCanonical,
      logOf(typedEdit(`${FREEFORM}UPC`, 21, [new Uint8Array([1])])),
    );
    expect(getProperties(survived)["BARCODE"]).toStrictEqual(["111"]);
  });

  it("ignores foreign means and unmapped 4CCs", () => {
    const data = snapshot({ props: { title: ["Old"] } });
    const out = overlayPropertySurface(
      data,
      logOf(textEdit("----:com.foo:TITLE", "Foreign"), textEdit("hdvd", "5")),
    );
    expect(getProperties(out)["TITLE"]).toStrictEqual(["Old"]);
  });

  it("keeps a canonical standard atom over a pending twin edit", () => {
    const data = snapshot({
      items: { "©nam": { value: "Native", property: "TITLE" } },
      freeform: [freeform("TITLE", "Twin")],
      props: { title: ["Native"] },
    });
    const out = overlayPropertySurface(
      data,
      logOf(textEdit(`${FREEFORM}TITLE`, "Edited")),
    );
    expect(getProperties(out)["TITLE"]).toStrictEqual(["Native"]);
  });

  it("lets a pending standard edit beat an existing freeform twin", () => {
    const data = snapshot({
      items: { "©nam": { value: "Old", property: "TITLE" } },
      freeform: [freeform("TITLE", "Twin")],
      props: { title: ["Old"] },
    });
    const out = overlayPropertySurface(data, logOf(textEdit("©nam", "New")));
    expect(getProperties(out)["TITLE"]).toStrictEqual(["New"]);
  });

  it("reads a freeform RATING atom through its derived property key", () => {
    const data = snapshot({ props: {} });
    const out = overlayPropertySurface(
      data,
      logOf(textEdit(`${FREEFORM}RATING`, "0.333333")),
    );
    expect(getProperty(out, "RATING")).toStrictEqual("0.333333");
  });
});

describe("overlayBasicTagData: tag() reads the native atoms", () => {
  it("reads title/artist/album/comment/genre from the standard atoms", () => {
    const data = snapshot({
      items: {
        "©nam": { value: "Title", property: "TITLE" },
        "©ART": { value: "Artist", property: "ARTIST" },
        "©alb": { value: "Album", property: "ALBUM" },
        "©cmt": { value: "Comment", property: "COMMENT" },
        "©gen": { value: "Genre", property: "GENRE" },
      },
      props: {
        title: ["Title"],
        artist: ["Artist"],
        album: ["Album"],
        comment: ["Comment"],
        genre: ["Genre"],
      },
    });
    expect(getBasicTagData(overlayBasicTagData(data, new Map()))).toStrictEqual(
      {
        title: "Title",
        artist: "Artist",
        album: "Album",
        comment: "Comment",
        genre: "Genre",
        year: 0,
        track: 0,
      },
    );
  });

  it("reads a typed setter's new value, not the stale atom entry", () => {
    const data = snapshot({
      items: { "©nam": { value: "Old", property: "TITLE" } },
      props: { title: ["Old"] },
    });
    const written = setBasicTagData(data, { title: "New" });
    expect(
      getBasicTagData(overlayBasicTagData(written, new Map())).title,
    ).toStrictEqual("New");
  });

  it("reads a title a write created without an _mp4Items entry", () => {
    const written = setBasicTagData(snapshot({ props: {} }), { title: "X" });
    expect(
      getBasicTagData(overlayBasicTagData(written, new Map())).title,
    ).toStrictEqual("X");
  });

  it("prefers the property-written standard atom for a pending twin", () => {
    const written = setBasicTagData(snapshot({ props: {} }), { title: "X" });
    const out = overlayBasicTagData(
      written,
      logOf(textEdit(`${FREEFORM}TITLE`, "T")),
    );
    expect(getBasicTagData(out).title).toStrictEqual("X");
  });

  it("reads a typed clear as empty even with a stale entry", () => {
    const data = snapshot({
      items: { "©nam": { value: "Old", property: "TITLE" } },
      props: { title: ["Old"] },
    });
    const cleared = setBasicTagData(data, { title: "" });
    expect(
      getBasicTagData(overlayBasicTagData(cleared, new Map())).title,
    ).toStrictEqual("");
  });

  it("reads a pending standard edit", () => {
    const data = snapshot({ props: {} });
    const out = overlayBasicTagData(data, logOf(textEdit("©nam", "Pending")));
    expect(getBasicTagData(out).title).toStrictEqual("Pending");
  });

  it("a pending removal reads absent", () => {
    const data = snapshot({
      items: { "©nam": { value: "Old", property: "TITLE" } },
      props: { title: ["Old"] },
    });
    const out = overlayBasicTagData(data, logOf(removal("©nam")));
    expect(getBasicTagData(out).title).toStrictEqual("");
  });

  it("reads the track numerator and re-derives the pair", () => {
    const data = snapshot({
      items: { trkn: { value: "", property: "TRACKNUMBER" } },
      props: { trackNumber: ["1/10"], track: 1 },
    });
    const pending = overlayBasicTagData(data, logOf(textEdit("trkn", "7/9")));
    expect(getBasicTagData(pending).track).toStrictEqual(7);
    expect(pending.trackNumber).toStrictEqual(["7/9"]);
    const gone = overlayBasicTagData(data, logOf(removal("trkn")));
    expect(getBasicTagData(gone).track).toStrictEqual(0);
    expect(gone.trackNumber).toBeUndefined();
  });

  it("reads the year from the native date and treats an unparseable one as 0", () => {
    const data = snapshot({
      items: { "©day": { value: "2020-01-02", property: "DATE" } },
      props: { date: ["2020-01-02"], year: 2020 },
    });
    const pending = overlayBasicTagData(data, logOf(textEdit("©day", "2021")));
    expect(getBasicTagData(pending).year).toStrictEqual(2021);
    const unknown = overlayBasicTagData(
      data,
      logOf(textEdit("©day", "unknown")),
    );
    expect(getBasicTagData(unknown).year).toStrictEqual(0);
  });

  it("ignores a freeform twin when the native atom exists", () => {
    const data = snapshot({
      items: { "©nam": { value: "Native", property: "TITLE" } },
      freeform: [freeform("TITLE", "Twin")],
      props: { title: ["Native"] },
    });
    expect(
      getBasicTagData(overlayBasicTagData(data, new Map())).title,
    ).toStrictEqual("Native");
    expect(
      getProperties(overlayPropertySurface(data, new Map()))["TITLE"],
    ).toStrictEqual(["Native"]);
  });

  it("keeps a twin-only title until that atom is edited", () => {
    // No log: the snapshot's property surface is the read source (the
    // properties() side of the twin asymmetry is taglib-6ubi.22). An
    // unrelated pending atom must not switch it (I2); a pending ©nam edit or
    // removal still takes over.
    const data = snapshot({
      freeform: [freeform("TITLE", "Twin")],
      props: { title: ["Twin"] },
    });
    const unrelated = overlayBasicTagData(data, logOf(textEdit("aART", "AA")));
    expect(getBasicTagData(unrelated).title).toStrictEqual("Twin");
    const removed = overlayBasicTagData(data, logOf(removal("©nam")));
    expect(getBasicTagData(removed).title).toStrictEqual("");
  });
});

describe("getLyrics", () => {
  it("falls back to the snapshot's lyrics", () => {
    const data = snapshot({ props: { lyrics: ["OLD"] } });
    expect(getLyrics(data, new Map())).toStrictEqual([
      { text: "OLD", description: "", language: "" },
    ]);
  });

  it("overlays a pending ©lyr edit", () => {
    const data = snapshot({ props: { lyrics: ["OLD"] } });
    expect(getLyrics(data, logOf(textEdit("©lyr", "NEW")))).toStrictEqual([
      { text: "NEW", description: "", language: "" },
    ]);
  });

  it("a pending removal clears the lyrics", () => {
    const data = snapshot({ props: { lyrics: ["OLD"] } });
    expect(getLyrics(data, logOf(removal("©lyr")))).toStrictEqual([]);
  });

  it("does not read the unowned freeform LYRICS twin", () => {
    expect(
      getLyrics(
        snapshot({ props: {} }),
        logOf(textEdit(`${FREEFORM}LYRICS`, "T")),
      ),
    ).toStrictEqual([]);
  });
});
