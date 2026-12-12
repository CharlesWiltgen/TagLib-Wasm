/**
 * @fileoverview Raw-string / numeric-mirror field pairs.
 *
 * Two tag fields are stored twice: a RAW string that is authoritative and can
 * hold what a number cannot ("1975-10-31", "3/12", "03"), and a narrowed numeric
 * MIRROR that the typed `tag()` surface promises (`year`, `track`). Both map to
 * the same TagLib wire key, so exactly one of them may cross the boundary.
 *
 * The rules are few but easy to get subtly wrong, and they were previously
 * hand-written at seven sites across two files. The copies drifted, and the
 * drift was not cosmetic — every bug below came from one site knowing a rule its
 * twin did not:
 *
 *   - taglib-qpl: `setProperty` left a stale mirror when the new raw value did
 *     not parse, so `tag().track` reported the previous number.
 *   - taglib-qpl: `setProperty("")` did not clear, so a deletion was a silent
 *     no-op and the old number was written back to disk.
 *   - taglib-iyfr: both of the above were still live for `date`/`year`, because
 *     only the `trackNumber`/`track` copy had been fixed.
 *
 * So the rules live here once, and adding a third pair is a one-line change.
 */

/** A raw-string field and the numeric mirror derived from it. */
export type MirrorField = {
  /** camelCase key holding the raw string. Authoritative. */
  readonly raw: string;
  /** camelCase key holding the narrowed number. Derived, never authoritative. */
  readonly numeric: string;
  /**
   * camelCase key of the sibling total this field's pair folds with, when the
   * format stores number and total in one value (track/disc on MP3/MP4).
   */
  readonly pairTotal?: string;
};

export const MIRROR_FIELDS: readonly MirrorField[] = [
  { raw: "date", numeric: "year" },
  { raw: "trackNumber", numeric: "track", pairTotal: "totalTracks" },
];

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
 * The two pairs by name. Exported so callers need no unchecked cast over a
 * lookup that can return undefined — renaming a field in MIRROR_FIELDS then
 * fails at build time here instead of throwing at the first read.
 */
export const DATE_MIRROR: MirrorField = MIRROR_FIELDS[0];
export const TRACK_MIRROR: MirrorField = MIRROR_FIELDS[1];

/** The pair whose raw key is `key`, if any. */
export function mirrorForRawKey(key: string): MirrorField | undefined {
  return MIRROR_FIELDS.find((f) => f.raw === key);
}

/** The pair whose numeric key is `key`, if any. */
export function mirrorForNumericKey(key: string): MirrorField | undefined {
  return MIRROR_FIELDS.find((f) => f.numeric === key);
}

/** True when a value is present — tolerates the scalar/array shapes tagData mixes. */
function hasValue(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return v !== undefined && v !== null && v !== "";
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

/**
 * True when `key` is a numeric mirror whose raw partner currently holds a value.
 *
 * Both keys translate to one wire key, so emitting both would collide — the raw
 * string wins because it carries strictly more information. Used by the WASI
 * property snapshot and by the msgpack encoder, which previously each inlined
 * their own copy of this test.
 */
export function isShadowedNumericMirror(
  data: Record<string, unknown>,
  key: string,
): boolean {
  const field = mirrorForNumericKey(key);
  return field !== undefined && hasValue(data[field.raw]);
}

/**
 * Stage a RAW write: store the value list verbatim and re-derive the mirror.
 *
 * Only an EMPTY list is a clear. `[""]` is a literal empty value and
 * `["", "2024"]` stays a two-element list; collapsing either into a deletion
 * would silently destroy a write the caller made. An empty list clears the
 * whole pair — the raw and numeric keys and any pending sibling total, which
 * must not survive in the cache and re-emit as "0/total" — which is also what
 * lets `clearTags()` remove the field under WASI's merge model; an unparseable
 * first value drops the mirror rather than leaving a stale number behind.
 * Mutates `target`.
 */
export function stageRawWrite(
  target: Record<string, unknown>,
  field: MirrorField,
  values: readonly string[],
): void {
  if (values.length === 0) {
    delete target[field.raw];
    delete target[field.numeric];
    if (field.pairTotal !== undefined) delete target[field.pairTotal];
    return;
  }
  target[field.raw] = [...values];
  const narrowed = parseLeadingInt(values[0] ?? "");
  if (narrowed === undefined) delete target[field.numeric];
  else target[field.numeric] = narrowed;
}

/**
 * Stage a NUMERIC write from the typed `tag()` surface: the number is
 * authoritative, so the raw value is replaced rather than merged — a stale
 * "3/12" must not shadow a newly set 7.
 *
 * A non-positive value is a clear, staged as the explicit empty list (`[]`),
 * not by deleting the keys: under the delta model an absent key means
 * "untouched", so a delete is an implicit-clear channel that cannot express
 * this write once the intent is carried to the save. The clear owns the whole
 * pair, so any pending sibling total is cleared too — otherwise it would
 * survive in the cache and the int-pair fold would re-create the pair as
 * "0/total" on a save that meant to remove it. Mutates `target`.
 */
export function stageNumericWrite(
  target: Record<string, unknown>,
  field: MirrorField,
  value: number,
): void {
  if (value > 0) {
    target[field.numeric] = value;
    target[field.raw] = [String(value)];
    return;
  }
  target[field.raw] = [];
  delete target[field.numeric];
  if (field.pairTotal !== undefined) target[field.pairTotal] = [];
}

/**
 * Numeric value for the typed surface: the mirror when present, otherwise
 * narrowed from the raw string so a handle that only ever saw the raw value
 * still reports a number.
 */
export function readNumericMirror(
  data: Record<string, unknown>,
  field: MirrorField,
): number {
  const mirror = data[field.numeric];
  if (typeof mirror === "number" && mirror !== 0) return mirror;
  return parseLeadingInt(firstValueString(data[field.raw])) ?? 0;
}
