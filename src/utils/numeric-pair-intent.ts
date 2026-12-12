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
 * The rules are applied to the WHOLE operation after it is known, never per
 * key while iterating:
 *
 *  - A numerator clear owns the whole pair unless the SAME operation supplies
 *    a non-empty total, which pairs with the cleared numerator as `0/<total>`.
 *  - A raw pair ("n/total") supersedes a separate total; the separate total is
 *    cleared so it cannot contradict the pair.
 *  - A later total replaces the denominator of a number the handle already
 *    wrote (the later of a pair and a total wins).
 *  - A total-only write never synthesizes a numerator: the native planner
 *    pairs it with each owning tag's OWN number.
 *
 * Formats share this reducer. Where the pair is one stored value (MP3/MP4) the
 * native side folds the components; where it is two fields (Xiph, APE) both
 * components cross as independent properties.
 */

/** The raw/number field and the total field that share one pair. */
export interface NumericPair {
  readonly number: string;
  readonly total: string;
}

export const NUMERIC_PAIRS: readonly NumericPair[] = [
  { number: "trackNumber", total: "totalTracks" },
  { number: "discNumber", total: "totalDiscs" },
];

const PAIR_FIELDS = new Set(NUMERIC_PAIRS.flatMap((p) => [p.number, p.total]));

/** Whether `field` is one of the pair components this module owns. */
export function isNumericPairField(field: string): boolean {
  return PAIR_FIELDS.has(field);
}

const NO_CLEARS: ReadonlySet<string> = new Set();

function containsSlash(values: readonly string[]): boolean {
  return values.some((value) => value.includes("/"));
}

function stripDenominator(value: string): string {
  const slash = value.indexOf("/");
  return slash === -1 ? value : value.slice(0, slash);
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

/**
 * Fold one logical operation into the accumulated written-value record.
 *
 * Returns the pair components this operation must send to the live boundary:
 * the accumulated value for every pair the operation touches, so successive
 * writes resolve in the reducer rather than in whoever applied last. Pairs the
 * operation does not mention are absent (untouched fields never cross).
 */
export function applyNumericPairOperation(
  written: Map<string, readonly string[] | null>,
  entries: ReadonlyMap<string, readonly string[] | undefined>,
  cleared: ReadonlySet<string> = NO_CLEARS,
): Map<string, readonly string[] | null> {
  const pairDelta = new Map<string, readonly string[] | null>();
  for (const pair of NUMERIC_PAIRS) {
    const numberPresent = entries.has(pair.number);
    const totalPresent = entries.has(pair.total);
    if (!numberPresent && !totalPresent) continue;

    const number = numberPresent ? (entries.get(pair.number) ?? []) : undefined;
    const total = totalPresent ? (entries.get(pair.total) ?? []) : undefined;
    const numberCleared =
      number !== undefined && (number.length === 0 || cleared.has(pair.number));
    const totalCleared =
      total !== undefined && (total.length === 0 || cleared.has(pair.total));

    if (number === undefined) {
      // Total-only. Never synthesize a numerator here; a denominator the
      // handle already wrote as part of a pair is superseded.
      written.set(pair.total, totalCleared ? null : [...(total ?? [])]);
      const prior = written.get(pair.number);
      if (prior != null && containsSlash(prior)) {
        written.set(pair.number, [stripDenominator(prior[0])]);
      }
      recordPair(pairDelta, written, pair);
      continue;
    }

    if (numberCleared) {
      written.set(pair.number, null);
      written.set(
        pair.total,
        total !== undefined && !totalCleared ? [...total] : null,
      );
      recordPair(pairDelta, written, pair);
      continue;
    }

    written.set(pair.number, [...number]);
    if (containsSlash(number)) {
      // The caller's own pair is authoritative; a separate total is
      // redundant and must not survive beside it.
      written.set(pair.total, null);
    } else if (total !== undefined) {
      written.set(pair.total, totalCleared ? null : [...total]);
    }
    // A bare numerator keeps any total already written on this handle.
    recordPair(pairDelta, written, pair);
  }
  return pairDelta;
}
