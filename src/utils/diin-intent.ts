/**
 * @fileoverview The DSDIFF DIIN chunk's write intent.
 *
 * DIIN is the legacy DSDIFF tag: one Latin-1 string each for TITLE and ARTIST
 * (`dsdiffdiintag.cpp`), rendered through `toCString()` + `strlen`, so any
 * character above U+00FF or an embedded NUL would truncate the payload while
 * the chunk declares the longer length. A multi-value list is equally
 * unrepresentable. Such a value is deliberately EXCLUDED from the DIIN owner;
 * the ID3v2 owner still takes it.
 *
 * Exclusion alone was backend-divergent across successive writes: Embind
 * applies each write immediately (so DIIN held the last REPRESENTABLE value),
 * while WASI's save only knows the final written value (so DIIN kept whatever
 * was on disk). The policy is now stated once: **the last representable write
 * wins**. Both adapters record it here, and a save/reconstruct replays it
 * before the final written value when that final value is excluded, so the
 * physical DIIN bytes agree.
 */

import { fromTagLibKey, toTagLibKey } from "../constants/properties.ts";

/** The two fields DIIN carries, in its own camel spelling. */
export const DIIN_FIELDS = ["title", "artist"] as const;

/** DIIN's record: the last representable value per field, or an explicit clear. */
export type DiinIntent = Map<string, readonly string[] | null>;

/** One replay entry: `values` empty is a clear. */
export interface DeferredWrite {
  readonly key: string;
  readonly values: string[];
}

/**
 * Whether DIIN can carry `values`: empty is a clear (always representable),
 * otherwise exactly one Latin-1 string with no embedded NUL.
 */
export function isDiinRepresentable(values: readonly string[]): boolean {
  if (values.length === 0) return true;
  if (values.length !== 1) return false;
  for (const character of values[0] ?? "") {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0 || code > 0xff) return false;
  }
  return true;
}

/**
 * Fold one property write into the DIIN record. A representable write or a
 * clear replaces the record; an unrepresentable one leaves the previous
 * representable value (or the absence of one) in place.
 */
export function recordDiinIntent(
  intent: DiinIntent,
  entries: Readonly<Record<string, readonly string[] | undefined>>,
): void {
  for (const [key, values] of Object.entries(entries)) {
    if (values === undefined) continue;
    const field = fromTagLibKey(toTagLibKey(key));
    if (!(DIIN_FIELDS as readonly string[]).includes(field)) continue;
    if (!isDiinRepresentable(values)) continue;
    intent.set(field, values.length === 0 ? null : [...values]);
  }
}

/**
 * The DIIN replay a save/reconstruct must send BEFORE the final written
 * values. Needed only when the final SCALAR write is excluded from DIIN (a
 * property-map write never reaches DIIN); a representable scalar value (or a
 * clear) already reaches DIIN through the normal delta entry.
 */
export function deferredDiinWrites(
  intent: ReadonlyMap<string, readonly string[] | null>,
  written: ReadonlyMap<
    string,
    { readonly scalar?: { readonly values: readonly string[] | null } }
  >,
): DeferredWrite[] {
  const deferred: DeferredWrite[] = [];
  for (const [field, values] of intent) {
    const scalar = written.get(field)?.scalar;
    if (scalar === undefined) continue;
    const final = scalar.values;
    if (final === null || final.length === 0) continue;
    if (isDiinRepresentable(final)) continue;
    deferred.push({ key: field, values: values === null ? [] : [...values] });
  }
  return deferred;
}
