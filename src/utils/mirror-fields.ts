/**
 * @fileoverview Scalar parsing helpers for raw-string / numeric-mirror fields.
 *
 * Raw values (for example `"1975-10-31"` or `"3/12"`) carry more information
 * than the narrowed numeric read (`year`, `track`); these helpers are the one
 * definition of how the raw spelling narrows and how mixed scalar/array shapes
 * stringify.
 */

/**
 * Leading integer of a raw field value, or `undefined` when it does not parse.
 * The single definition of the narrowing convention: `parseInt` semantics, so
 * "3/12" is 3 and "03" is 3, and a non-numeric value has no mirror at all.
 */
export function parseLeadingInt(raw: string): number | undefined {
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * The year a raw date names: its leading digits, or the first four of a
 * longer run, as TagLib's ID3v2 and INFO year() read a date's first four
 * characters ("1975-10-31" and the compact "19751031" are both 1975). Fewer than
 * four digits are a year only when nothing follows: "199?" names none.
 * `undefined` when the value names no year. The same rule is date_year() in
 * src/capi/taglib_property_spellings.h, with the white space TagLib strips.
 */
export function parseYear(raw: string): number | undefined {
  const digits = /^[\t\n\f\r ]*(\d{4}|\d{1,3}[\t\n\f\r ]*$)/.exec(raw)?.[1];
  return digits === undefined ? undefined : Number.parseInt(digits, 10);
}

/** Stringify a primitive scalar; non-primitive values yield "". */
export function stringifyScalar(v: unknown): string {
  const t = typeof v;
  return t === "string" ||
    t === "number" ||
    t === "boolean" ||
    t === "bigint" ||
    t === "symbol"
    ? String(v)
    : "";
}
