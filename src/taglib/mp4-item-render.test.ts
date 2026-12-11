/**
 * Pending MP4 item reads are rendered like `getMP4Item` after the edit has
 * been applied (ADR-010 decision 8): the handler type decides the string form,
 * so `tmpo "120.5"` reads `"120"` and `trkn "07/09"` reads `"7/9"`.
 */

import { describe, expect, it } from "vite-plus/test";
import type { AtomEdit } from "./mp4-atom-edits.ts";
import { asciiUpper } from "./mp4-atom-fields.ts";
import { renderItemValue } from "./mp4-item-render.ts";

const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

/** A text edit, as the facade's setMP4Item primitive builds it. */
function textEdit(key: string, ...values: string[]): AtomEdit {
  return { key, type: 1, values: values.map(encode) };
}

/** An edit carrying raw typed values (AtomDataType code, bytes). */
function typedEdit(key: string, type: number, values: Uint8Array[]): AtomEdit {
  return { key, type, values };
}

/** Mapped 4CCs: TagLib's `itemFromProperty` builds the item, then
 * `itemToProperty` renders it back. */
const MAPPED_RENDERS: ReadonlyArray<readonly [string, string, string]> = [
  ["tmpo", "120.5", "120"],
  ["tmpo", "03", "3"],
  ["trkn", "07/09", "7/9"],
  ["trkn", "5/10", "5/10"],
  ["trkn", "5", "5"],
  ["disk", "5/0", "5"],
  ["disk", "5/10", "5/10"],
  ["cpil", "true", "0"],
  ["cpil", "1", "1"],
  ["pgap", "true", "0"],
  ["pgap", "1", "1"],
  ["pcst", "0", "0"],
  ["shwm", "false", "0"],
  ["©mvi", "03", "3"],
  ["©mvc", "12", "12"],
  ["tvsn", "", "0"],
  ["tvsn", "3", "3"],
  ["tves", "7", "7"],
  ["tmpo", "3000000000", "2147483647"],
  ["tves", "-5", "-5"],
  ["cpil", "4294967296", "1"],
  ["tmpo", "\u00a05", "0"],
  ["tmpo", "\u20035", "5"],
  ["tmpo", "\uFEFF5", "0"],
  ["purl", "http://example.test", "http://example.test"],
  ["egid", "id-1", "id-1"],
  ["©enc", "Lavf", "Lavf"],
];

describe("renderItemValue: mapped 4CC handlers", () => {
  for (const [atom, value, expected] of MAPPED_RENDERS) {
    it(`${atom} "${value}" reads "${expected}"`, () => {
      expect(renderItemValue(atom, textEdit(atom, value))).toStrictEqual(
        expected,
      );
    });
  }
});

describe("renderItemValue: unmapped 4CCs keep the int-probe rule", () => {
  // The primitive stores an unmapped atom as Int only when the value parses
  // as a whole integer; otherwise it is a text item (taglib-uj2b).
  const UNMAPPED_RENDERS: ReadonlyArray<readonly [string, string, string]> = [
    ["zzzz", "hello", "hello"],
    ["zzzz", "42", "42"],
    ["hdvd", "5", "5"],
    ["hdvd", "120.5", "120.5"],
    ["rate", "100", "100"],
    ["stik", "300", "300"],
    ["hdvd", "\u20035", "\u20035"],
    ["hdvd", "\uFEFF5", "\uFEFF5"],
  ];
  for (const [atom, value, expected] of UNMAPPED_RENDERS) {
    it(`${atom} "${value}" reads "${expected}"`, () => {
      expect(renderItemValue(atom, textEdit(atom, value))).toStrictEqual(
        expected,
      );
    });
  }

  it("uses the handler only when TagLib maps the atom to a property", () => {
    // `tmpo` is mapped (Int), `hdvd` is not: the same text renders differently.
    expect(renderItemValue("tmpo", textEdit("tmpo", "120.5"))).toStrictEqual(
      "120",
    );
    expect(renderItemValue("hdvd", textEdit("hdvd", "120.5"))).toStrictEqual(
      "120.5",
    );
  });
});

describe("renderItemValue: freeform atoms", () => {
  const UPC = "----:com.apple.iTunes:UPC";

  it("renders the first UTF-8 value of a text freeform atom", () => {
    expect(renderItemValue(UPC, textEdit(UPC, "0123", "999"))).toStrictEqual(
      "0123",
    );
  });

  it("renders a foreign-mean freeform atom the same way", () => {
    const FOREIGN = "----:com.foo:LABEL";
    expect(renderItemValue(FOREIGN, textEdit(FOREIGN, "Acme"))).toStrictEqual(
      "Acme",
    );
  });

  it("has no string form for a typed freeform atom", () => {
    expect(
      renderItemValue(UPC, typedEdit(UPC, 21, [new Uint8Array([1, 2, 3, 4])])),
    ).toStrictEqual("");
  });

  it("has no string form for an implicit freeform atom", () => {
    expect(
      renderItemValue(UPC, typedEdit(UPC, 0, [encode("bytes")])),
    ).toStrictEqual("");
  });

  it("preserves a leading byte-order mark", () => {
    expect(renderItemValue(UPC, textEdit(UPC, "\uFEFFx"))).toStrictEqual(
      "\uFEFFx",
    );
  });

  it("renders a removal as empty", () => {
    expect(
      renderItemValue(UPC, { key: UPC, type: 1, values: [] }),
    ).toStrictEqual("");
  });
});

describe("asciiUpper", () => {
  it("upper-cases ASCII only", () => {
    expect(asciiUpper("iTunNORM")).toStrictEqual("ITUNNORM");
    expect(asciiUpper("Straße")).toStrictEqual("STRAßE");
    // The contrast: String#toUpperCase expands ß, ASCII-only must not.
    expect("Straße".toUpperCase()).toStrictEqual("STRASSE");
    expect(asciiUpper("Café")).toStrictEqual("CAFé");
  });
});
