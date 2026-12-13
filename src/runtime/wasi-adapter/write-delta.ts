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
import {
  isPairComponentKey,
  pairIntentWire,
  type PairIntentState,
  type PairWireEntry,
} from "../../utils/pair-intent.ts";
import {
  scopedWriteEntries,
  type FieldWrite,
} from "../../taglib/write-record/index.ts";
import type { AliasRecord } from "./alias-spellings.ts";

/** One `_delta` wire entry: the values a field now holds, or a clear. */
export interface WriteDeltaEntry {
  readonly key: string;
  readonly values: string[];
  readonly remove: boolean;
  /**
   * Present only for a scalar `tag()` setter: TagLib's TagUnion broadcast.
   * A property-map write omits it and follows File::setProperties ownership.
   */
  readonly tagSet?: true;
}

/**
 * The `_delta` list: one entry per scoped write in seq order, the alias clears
 * of each scope, then the pair entries. A field may contribute TWO entries
 * (a scalar broadcast and a property-map write); the native side expands each
 * over its own physical owners, in this order, so each owner ends on the
 * latest write that reached it.
 */
export function buildWriteDelta(
  written: ReadonlyMap<string, FieldWrite>,
  aliases: ReadonlyMap<string, AliasRecord>,
  pairIntent: PairIntentState,
): (WriteDeltaEntry | PairWireEntry)[] {
  const scoped = scopedWriteEntries(written);
  const canonicalKeys = new Set(
    scoped.map((entry) => toTagLibKey(entry.field)),
  );
  const entries: WriteDeltaEntry[] = [];
  for (const entry of scoped) {
    const key = toTagLibKey(entry.field);
    const values = entry.values === null ? [] : [...entry.values];
    const scope = entry.tagSet ? { tagSet: true as const } : {};
    entries.push({ key, values, remove: values.length === 0, ...scope });
    const alias = aliases.get(entry.field);
    if (alias === undefined) continue;
    for (const spelling of Object.keys(alias.spellings)) {
      if (spelling === key || canonicalKeys.has(spelling)) continue;
      entries.push({ key: spelling, values: [], remove: true, ...scope });
    }
  }
  return [...entries, ...pairIntentWire(pairIntent)];
}
