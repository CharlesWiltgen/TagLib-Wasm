/**
 * The WASI write delta: the property values a handle actually wrote, encoded
 * for the `_delta` control key (write-intent Task 8).
 *
 * The save used to ship the whole tag-data snapshot, and C++ replayed it
 * through TagLib's replace-style `setProperties` — which rewrites every tag
 * from a merged projection that never held a secondary tag's fields. Under
 * intent the wire is a DELTA: one `{key, values, remove}` entry per key the
 * caller wrote, with an empty list as the explicit clear. `[]` and `[""]` stay
 * distinct, a multi-value list stays multi, and untouched fields are not sent
 * at all.
 *
 * Alias spellings (decision taglib-ry0r) are the one addition: a file may hold
 * a field under a non-canonical key ("ALBUM ARTIST" for ALBUMARTIST,
 * ORGANIZATION for LABEL). Editing the field must remove those spellings, so
 * a clear is added for each spelling the file was read under. Untouched
 * fields keep their spellings because they never cross the wire.
 */

import { toTagLibKey } from "../../constants/properties.ts";
import { canonicalField } from "../../taglib/mp4-atom-edits.ts";
import { isControlKey } from "../../utils/control-keys.ts";
import {
  ambiguousPairError,
  applyNumericPairOperation,
  isNumericPairField,
  type NumericPairOptions,
} from "../../utils/numeric-pair-intent.ts";
import type { AliasRecord } from "./alias-spellings.ts";

/** One `_delta` wire entry: the values a field now holds, or a clear. */
export interface WriteDeltaEntry {
  readonly key: string;
  readonly values: string[];
  readonly remove: boolean;
}

/** The committed written-value record and the components to send live. */
export interface WrittenRecord {
  readonly written: Map<string, readonly string[] | null>;
  readonly pairDelta: ReadonlyMap<string, readonly string[] | null>;
}

/**
 * Record the values one property write staged.
 *
 * An absent or empty value list is an explicit clear (`null`). The number/
 * total components are resolved by the SHARED reducer over the whole logical
 * operation (src/utils/numeric-pair-intent.ts), so key order and backend stop
 * deciding which clear wins; a cleared number still clears the sibling total
 * because the reducer owns the pair, not the individual key.
 *
 * The input record is not mutated: an ambiguous pair edit throws before the
 * caller commits anything, and no partial record can survive a rejected write.
 * `_`-prefixed keys are write-time directives, never properties.
 */
export function recordWrittenValues(
  written: ReadonlyMap<string, readonly string[] | null>,
  entries: Readonly<Record<string, readonly string[] | undefined>>,
  options: NumericPairOptions,
): WrittenRecord {
  const canonical = new Map<string, readonly string[] | undefined>();
  for (const [key, values] of Object.entries(entries)) {
    // Reserved `_`+lowercase directives never cross as properties; `_FOO` is
    // legitimate user metadata (taglib-984r review).
    if (isControlKey(key)) continue;
    canonical.set(canonicalField(key), values);
  }
  const fold = applyNumericPairOperation(
    written,
    canonical,
    new Set(),
    options,
  );
  if (fold.ambiguous !== undefined) throw ambiguousPairError(fold.ambiguous);
  for (const [field, values] of canonical) {
    if (isNumericPairField(field)) continue;
    const cleared = values === undefined || values.length === 0;
    fold.written.set(field, cleared ? null : [...values]);
  }
  return { written: fold.written, pairDelta: fold.delta };
}

/** Commit a resolved record into the handle's mutable map. */
export function commitWrittenValues(
  written: Map<string, readonly string[] | null>,
  record: WrittenRecord,
): void {
  written.clear();
  for (const [field, values] of record.written) written.set(field, values);
}

/** The `_delta` list: written values, then a clear per alias spelling. */
export function buildWriteDelta(
  written: ReadonlyMap<string, readonly string[] | null>,
  aliases: ReadonlyMap<string, AliasRecord>,
): WriteDeltaEntry[] {
  const entries = new Map<string, string[]>();
  for (const [field, values] of written) {
    entries.set(toTagLibKey(field), values === null ? [] : [...values]);
  }
  for (const [field, record] of aliases) {
    const canonical = toTagLibKey(field);
    if (!entries.has(canonical)) continue;
    for (const spelling of Object.keys(record.spellings)) {
      if (spelling !== canonical && !entries.has(spelling)) {
        entries.set(spelling, []);
      }
    }
  }
  return [...entries].map(([key, values]) => ({
    key,
    values,
    remove: values.length === 0,
  }));
}
