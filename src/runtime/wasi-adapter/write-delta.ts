/**
 * The WASI write delta: the property values and numeric pair components a
 * handle actually staged, encoded for the `_delta` control key.
 *
 * Non-pair properties are one `{key, values, remove}` entry per written key;
 * numeric components are typed `{family, slot, values, remove, seq}` entries
 * (no `key`) so the native decoder can rebuild the PairIntentState and group
 * same-operation assignments by equal `seq`. `[]` and `[""]` stay distinct,
 * and untouched fields are not sent at all.
 *
 * Alias spellings (decision taglib-ry0r) are the one addition: a file may hold
 * a field under a non-canonical key ("ALBUM ARTIST" for ALBUMARTIST), so a
 * clear is added for each spelling the file was read under.
 */

import { toTagLibKey } from "../../constants/properties.ts";
import { canonicalField } from "../../taglib/mp4-atom-edits.ts";
import { isControlKey } from "../../utils/control-keys.ts";
import {
  isPairComponentKey,
  pairIntentWire,
  type PairIntentState,
  type PairWireEntry,
} from "../../utils/pair-intent.ts";
import type { AliasRecord } from "./alias-spellings.ts";

/** One `_delta` wire entry: the values a field now holds, or a clear. */
export interface WriteDeltaEntry {
  readonly key: string;
  readonly values: string[];
  readonly remove: boolean;
}

/**
 * Record the values one NON-PAIR property write staged. Pair components are
 * staged separately as slots (`pair-intent.ts`) and never enter this record.
 */
export function recordWrittenValues(
  written: ReadonlyMap<string, readonly string[] | null>,
  entries: Readonly<Record<string, readonly string[] | undefined>>,
): Map<string, readonly string[] | null> {
  const next = new Map(written);
  for (const [key, values] of Object.entries(entries)) {
    // Reserved `_`+lowercase directives never cross as properties; `_FOO` is
    // legitimate user metadata (taglib-984r review).
    if (isControlKey(key)) continue;
    const field = canonicalField(key);
    if (isPairComponentKey(field)) continue;
    const cleared = values === undefined || values.length === 0;
    next.set(field, cleared ? null : [...values]);
  }
  return next;
}

/** Commit a resolved record into the handle's mutable map. */
export function commitWrittenValues(
  written: Map<string, readonly string[] | null>,
  record: ReadonlyMap<string, readonly string[] | null>,
): void {
  written.clear();
  for (const [field, values] of record) written.set(field, values);
}

/** The `_delta` list: written values, alias clears, then pair entries. */
export function buildWriteDelta(
  written: ReadonlyMap<string, readonly string[] | null>,
  aliases: ReadonlyMap<string, AliasRecord>,
  pairIntent: PairIntentState,
): (WriteDeltaEntry | PairWireEntry)[] {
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
  return [
    ...[...entries].map(([key, values]) => ({
      key,
      values,
      remove: values.length === 0,
    })),
    ...pairIntentWire(pairIntent),
  ];
}
