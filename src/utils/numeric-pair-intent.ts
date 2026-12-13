/**
 * @fileoverview The number/total components one logical write intends.
 *
 * A pair can be expressed as a raw value ("3/12"), a bare number plus a
 * separate total, or a clear. The same logical operation must produce the same
 * written-value record on both backends — live and in a save-as reconstruction
 * — regardless of the ORDER its keys arrived in. The previous per-key handling
 * made `{totalTracks, trackNumber}` and `{trackNumber, totalTracks}` different
 * files on WASI, and the two adapters disagreed about which clear wins.
 *
 * This is the SINGLE reducer both adapters and the reconstruct replay use. It
 * never mutates its input; a caller commits `written` only when no `ambiguous`
 * key came back, so a rejected edit cannot leave a partial record behind.
 *
 * The rules are applied to the WHOLE operation after it is known, never per
 * key while iterating:
 *
 *  - A numerator clear owns the whole pair unless the SAME operation supplies
 *    a non-empty total, which pairs with the cleared numerator as `0/<total>`.
 *  - A raw pair ("n/total") supersedes a separate total; the separate total is
 *    cleared so it cannot contradict the pair (on a format that stores the
 *    pair in one value; separate fields stay independent).
 *  - A later total replaces the denominator of a number the handle already
 *    wrote (the later of a pair and a total wins).
 *  - A total-only write never synthesizes a numerator: the native planner
 *    pairs it with each owning tag's OWN number.
 *  - A bare number keeps a total the handle already wrote; with no written
 *    total it inherits the denominator the file's visible value states, which
 *    is the documented `tag().setTrack()` contract. An explicit total clear is
 *    never inherited over.
 *
 * When the pair is ONE stored value the operation is AMBIGUOUS if a total
 * would have to choose between several numerators (a staged multi-value
 * numerator, or an on-disk owner that states several). The reducer returns the
 * offending TagLib key instead of silently collapsing the list; both adapters
 * translate that into the same `MetadataError`/AMBIGUOUS_VALUE at the public
 * write. A pending raw ID3v2 edit of the pair's frame is the same save's final
 * word for those frames, so it resolves — rather than creates — the conflict.
 */

import { MetadataError } from "../errors/classes.ts";

/** The raw/number field and the total field that share one pair. */
export interface NumericPair {
  readonly number: string;
  readonly total: string;
  /** The ID3v2 frame that stores the combined value (MPEG only). */
  readonly frameId: string;
}

export const NUMERIC_PAIRS: readonly NumericPair[] = [
  { number: "trackNumber", total: "totalTracks", frameId: "TRCK" },
  { number: "discNumber", total: "totalDiscs", frameId: "TPOS" },
];

const PAIR_FIELDS = new Set(NUMERIC_PAIRS.flatMap((p) => [p.number, p.total]));

/** Whether `field` is one of the pair components this module owns. */
export function isNumericPairField(field: string): boolean {
  return PAIR_FIELDS.has(field);
}

/**
 * Whether a non-MP4 format stores number and total in ONE value, so the native
 * side folds them and the reducer must guard against ambiguous folds. MPEG
 * (MP3 and the ADTS AAC flavour of the same container) is the only one; MP4
 * has its own atom pipeline.
 */
export function storesCombinedPair(format: string): boolean {
  return format === "MP3" || format === "AAC";
}

/** The shared rejection both adapters raise for an ambiguous pair edit. */
export function ambiguousPairError(field: string): MetadataError {
  return new MetadataError(
    "write",
    `Ambiguous track/disc pair edit: ${field} has several values and a total would have to choose one (AMBIGUOUS_VALUE)`,
    field,
    { code: "AMBIGUOUS_VALUE" },
  );
}

/** How the reducer sees the handle's current state. */
export interface NumericPairOptions {
  /** Visible values of a pair component, as the handle currently reads it. */
  readonly read?: (field: string) => readonly string[] | undefined;
  /** Whether the same save replaces/removes this raw ID3v2 frame. */
  readonly isRawPending?: (frameId: string) => boolean;
  /**
   * Whether the format stores number and total in one value. `false` keeps the
   * components independent: multi-value totals and numbers are not ambiguous,
   * and a total never rewrites a number.
   */
  readonly foldsTotal: boolean;
}

/** The accumulated record plus the components this operation must send. */
export interface NumericPairFold {
  /** The written-value record after the operation (input is not mutated). */
  readonly written: Map<string, readonly string[] | null>;
  /** Pair components the operation must send to the live boundary. */
  readonly delta: Map<string, readonly string[] | null>;
  /** The TagLib key whose multiplicity made a combined fold ambiguous. */
  readonly ambiguous?: string;
}

const NO_CLEARS: ReadonlySet<string> = new Set();

function containsSlash(values: readonly string[]): boolean {
  return values.some((value) => value.includes("/"));
}

function slashSuffix(value: string): string {
  const slash = value.indexOf("/");
  return slash === -1 ? "" : value.slice(slash);
}

/**
 * Copy the accumulated components of one touched pair into the live delta.
 * An explicit clear is `null`; an absent component was never written.
 */
function recordPair(
  target: Map<string, readonly string[] | null>,
  written: ReadonlyMap<string, readonly string[] | null>,
  pair: NumericPair,
): void {
  for (const field of [pair.number, pair.total]) {
    const value = written.get(field);
    if (value !== undefined) target.set(field, value);
  }
}

/** The denominator a bare number can inherit from the handle's own record. */
function writtenSuffix(
  prior: readonly string[] | null | undefined,
): string | undefined {
  if (prior === null || prior === undefined || prior.length !== 1) {
    return undefined;
  }
  return containsSlash(prior) ? slashSuffix(prior[0]) : undefined;
}

/** The denominator a bare number can inherit from the visible read. */
function visibleSuffix(
  options: NumericPairOptions,
  pair: NumericPair,
): string | undefined {
  const visible = options.read?.(pair.number) ?? [];
  if (visible.length !== 1 || !containsSlash(visible)) return undefined;
  return slashSuffix(visible[0]);
}

/** The state one pair's fold operates on. */
interface PairFoldState {
  readonly written: Map<string, readonly string[] | null>;
  readonly delta: Map<string, readonly string[] | null>;
  readonly options: NumericPairOptions;
}

/**
 * Fold a total-only entry. The native planner pairs it with each owning tag's
 * own number, so the reducer records only the total (and strips a denominator
 * this handle stated earlier). A clear takes the same path: it strips the
 * stored denominator, and an owner with several numbers is just as
 * unrepresentable as it is for a value.
 */
function foldTotalOnly(
  state: PairFoldState,
  pair: NumericPair,
  totalValues: readonly string[],
  totalCleared: boolean,
): string | undefined {
  const next = state.written;
  const prior = next.get(pair.number);
  if (state.options.foldsTotal) {
    if (!totalCleared && totalValues.length > 1) return pair.total;
    if (prior !== null && prior !== undefined) {
      if (prior.length > 1) {
        // A staged multi-numerator: choosing one denominator would drop the
        // rest of the list, which is exactly the silent collapse the native
        // checks cannot see once it has happened here.
        return pair.number;
      }
      if (containsSlash(prior)) {
        next.set(pair.number, [prior[0].slice(0, prior[0].indexOf("/"))]);
      }
    } else if (prior === undefined) {
      const visible = state.options.read?.(pair.number) ?? [];
      if (visible.length > 1 && !state.options.isRawPending?.(pair.frameId)) {
        return pair.number;
      }
    }
  }
  next.set(pair.total, totalCleared ? null : [...totalValues]);
  return undefined;
}

/** Fold a numerator clear: the whole pair unless a total arrives with it. */
function foldClearedNumber(
  state: PairFoldState,
  pair: NumericPair,
  total: readonly string[] | undefined,
  totalCleared: boolean,
): string | undefined {
  if (
    state.options.foldsTotal &&
    total !== undefined &&
    !totalCleared &&
    total.length > 1
  ) {
    return pair.total;
  }
  state.written.set(pair.number, null);
  state.written.set(
    pair.total,
    total !== undefined && !totalCleared ? [...total] : null,
  );
  return undefined;
}

/**
 * Fold a stated numerator: a raw pair, a bare number (keeping a written or
 * visible total), or a number plus a separate total in the same operation.
 */
function foldStatedNumber(
  state: PairFoldState,
  pair: NumericPair,
  number: readonly string[],
  total: readonly string[] | undefined,
  totalCleared: boolean,
): string | undefined {
  const next = state.written;
  const folds = state.options.foldsTotal;
  if (folds && total !== undefined && !totalCleared) {
    if (number.length > 1) return pair.number;
    if (total.length > 1) return pair.total;
  }
  if (containsSlash(number)) {
    next.set(pair.number, [...number]);
    // The caller's own pair is authoritative; a separate total is redundant
    // and must not survive beside it where the pair is one stored value.
    if (folds) next.set(pair.total, null);
    else if (total !== undefined) {
      next.set(pair.total, totalCleared ? null : [...total]);
    }
    return undefined;
  }
  if (!folds) {
    next.set(pair.number, [...number]);
    if (total !== undefined) {
      next.set(pair.total, totalCleared ? null : [...total]);
    }
    return undefined;
  }
  const prior = next.get(pair.number);
  const writtenTotal = next.get(pair.total);
  next.set(pair.number, [...number]);
  if (total !== undefined) {
    next.set(pair.total, totalCleared ? null : [...total]);
    return undefined;
  }
  if (writtenTotal !== null && writtenTotal !== undefined) {
    // A total this handle already wrote stays; the native fold pairs it.
    return undefined;
  }
  // No written total: inherit a denominator (never after an explicit clear,
  // where `writtenTotal === null` outside a written raw pair). The visible
  // value is the on-disk pair, so both adapters agree here.
  const suffix =
    number.length === 1 && number[0] !== ""
      ? (writtenSuffix(prior) ??
        (writtenTotal === undefined
          ? visibleSuffix(state.options, pair)
          : undefined))
      : undefined;
  if (suffix !== undefined) next.set(pair.number, [number[0] + suffix]);
  return undefined;
}

/**
 * Fold one logical operation into the accumulated written-value record.
 *
 * Returns whether the record is still coherent and the pair components the
 * operation must send to the live boundary, so successive writes resolve in
 * the reducer rather than in whoever applied last. Pairs the operation does
 * not mention are absent from `delta` (untouched fields never cross).
 */
export function applyNumericPairOperation(
  written: ReadonlyMap<string, readonly string[] | null>,
  entries: ReadonlyMap<string, readonly string[] | undefined>,
  cleared: ReadonlySet<string> = NO_CLEARS,
  options: NumericPairOptions,
): NumericPairFold {
  const state: PairFoldState = {
    written: new Map(written),
    delta: new Map<string, readonly string[] | null>(),
    options,
  };
  for (const pair of NUMERIC_PAIRS) {
    const numberPresent = entries.has(pair.number);
    const totalPresent = entries.has(pair.total);
    if (!numberPresent && !totalPresent) continue;

    const number = numberPresent ? (entries.get(pair.number) ?? []) : undefined;
    const total = totalPresent ? (entries.get(pair.total) ?? []) : undefined;
    const totalValues = total ?? [];
    const numberCleared =
      number !== undefined && (number.length === 0 || cleared.has(pair.number));
    const totalCleared =
      total !== undefined && (total.length === 0 || cleared.has(pair.total));

    let ambiguousKey: string | undefined;
    if (number === undefined) {
      ambiguousKey = foldTotalOnly(state, pair, totalValues, totalCleared);
    } else if (numberCleared) {
      ambiguousKey = foldClearedNumber(state, pair, total, totalCleared);
    } else {
      ambiguousKey = foldStatedNumber(state, pair, number, total, totalCleared);
    }
    if (ambiguousKey !== undefined) {
      return {
        written: state.written,
        delta: state.delta,
        ambiguous: ambiguousKey,
      };
    }
    recordPair(state.delta, state.written, pair);
  }
  return { written: state.written, delta: state.delta };
}
