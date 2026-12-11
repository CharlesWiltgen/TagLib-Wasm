/**
 * TS port of TagLib's MP4 item rendering (`mp4itemfactory.cpp`
 * `nameHandlerMap` + `itemToProperty`, ADR-010 decision 8).
 *
 * A pending atom edit is rendered exactly like `getMP4Item` reads the applied
 * item: the handler type decides the string form. The normalization is the
 * fresh-read one — `tmpo "120.5"` reads `"120"`, `trkn "07/09"` reads `"7/9"`,
 * `disk "5/0"` reads `"5"`, `cpil "true"` reads `"0"`.
 */

import type { AtomEdit } from "./mp4-atom-edits.ts";
import { MP4_ATOM_PROPERTY } from "./mp4-atom-fields.ts";

type Handler =
  | "freeform"
  | "intPair"
  | "intPairNoTrailing"
  | "bool"
  | "int"
  | "textOrInt"
  | "uint"
  | "longLong"
  | "byte"
  | "gnre"
  | "covr"
  | "stem"
  | "textImplicit"
  | "text";

/** TagLib's `nameHandlerMap()`, keyed by the atom's raw name. */
const HANDLERS: ReadonlyMap<string, Handler> = new Map([
  ["----", "freeform"],
  ["trkn", "intPair"],
  ["disk", "intPairNoTrailing"],
  ["cpil", "bool"],
  ["pgap", "bool"],
  ["pcst", "bool"],
  ["shwm", "bool"],
  ["tmpo", "int"],
  ["©mvi", "int"],
  ["©mvc", "int"],
  ["hdvd", "int"],
  ["rate", "textOrInt"],
  ["tvsn", "uint"],
  ["tves", "uint"],
  ["cnID", "longLong"],
  ["sfID", "uint"],
  ["atID", "uint"],
  ["geID", "uint"],
  ["cmID", "uint"],
  ["plID", "longLong"],
  ["stik", "byte"],
  ["rtng", "byte"],
  ["akID", "byte"],
  ["gnre", "gnre"],
  ["covr", "covr"],
  ["stem", "stem"],
  ["purl", "textImplicit"],
  ["egid", "textImplicit"],
]);

const decode = new TextDecoder();
// wcstol skips ASCII whitespace only; NBSP and friends end the scan.
const WHOLE_INTEGER = /^[ \t\n\v\f\r]*[+-]?\d+$/;
const LEADING_INTEGER = /^[ \t\n\v\f\r]*([+-]?\d+)/;
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

/**
 * `String::toInt` on wasm32: `wcstol` clamps to the 32-bit `long` range and the
 * cast to int keeps that value. ASCII whitespace only, like wcstol.
 */
function parseIntLike(text: string): number {
  const match = LEADING_INTEGER.exec(text);
  if (match === null) return 0;
  const value = Number(match[1]);
  if (value > INT32_MAX) return INT32_MAX;
  if (value < INT32_MIN) return INT32_MIN;
  return value;
}

/** The IntPair property form: the total is omitted when it is zero. */
function renderPair(text: string): string {
  const [first = "", second] = text.split("/");
  const number = parseIntLike(first);
  const total = second === undefined ? 0 : parseIntLike(second);
  return total === 0 ? String(number) : `${number}/${total}`;
}

/** Handler types the primitive's int probe stores as an Int item. */
function storedAsInt(handler: Handler): boolean {
  return (
    handler === "bool" ||
    handler === "int" ||
    handler === "uint" ||
    handler === "longLong" ||
    handler === "byte" ||
    handler === "gnre"
  );
}

/**
 * An unmapped 4CC keeps the primitive's int-probe rule: an Int item only when
 * the whole value parses as an integer, otherwise a text item.
 */
function renderUnmapped(atom: string, text: string): string {
  const handler = HANDLERS.get(atom);
  if (handler === "covr" || handler === "stem") return "";
  if (
    handler !== undefined &&
    storedAsInt(handler) &&
    WHOLE_INTEGER.test(text)
  ) {
    return String(parseIntLike(text));
  }
  return text;
}

/**
 * Render one pending atom edit the way `getMP4Item` reads the applied item.
 * A removal (no values) has no string form.
 */
export function renderItemValue(atom: string, edit: AtomEdit): string {
  if (edit.values.length === 0) return "";
  const value = edit.values[0];
  if (atom.startsWith("----:")) {
    // A freeform item is a StringList only when it is UTF-8; a typed atom is
    // a ByteVectorList and has no string form on the item read path.
    return edit.type === 1 ? decode.decode(value) : "";
  }
  const text = decode.decode(value);
  if (!MP4_ATOM_PROPERTY.has(atom)) return renderUnmapped(atom, text);
  switch (HANDLERS.get(atom)) {
    case "intPair":
    case "intPairNoTrailing":
      return renderPair(text);
    case "bool":
      return parseIntLike(text) !== 0 ? "1" : "0";
    case "int":
    case "gnre":
      return String(parseIntLike(text));
    case "uint":
      // String::number takes an int, so a UInt reads back signed on wasm32.
      return String(parseIntLike(text));
    case "byte":
      return String(parseIntLike(text) & 0xff);
    default:
      return text;
  }
}
