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

/** First element of an array value, or the scalar itself, as a string. */
export function firstValueString(v: unknown): string {
  if (Array.isArray(v)) {
    const first: unknown = v[0];
    return stringifyScalar(first);
  }
  return v === undefined || v === null ? "" : stringifyScalar(v);
}
