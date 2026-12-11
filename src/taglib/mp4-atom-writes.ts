/**
 * Shared MP4 write helpers used by both backends (ADR-010): the raw freeform
 * group diff a list write records, the RATING atom the rating channel mirrors,
 * and the property entries a typed `tag()` setter records for a rebuild.
 *
 * Everything here is pure; the backends keep their own state and write paths.
 */

import type { BasicTagData, RawMP4FreeformItem } from "../types/tags.ts";
import { canonicalField, type AtomEditLog } from "./mp4-atom-edits.ts";
import { renderItemValue } from "./mp4-item-render.ts";

/** The RATING freeform atom the ratings channel writes. */
export const RATING_ATOM = "----:com.apple.iTunes:RATING";

/** The pair atom and the raw property field it folds into. */
const PAIR_RAW_FIELDS = [
  ["trkn", "trackNumber"],
  ["disk", "discNumber"],
] as const;

/**
 * The folded raw pair values a write supersedes, by field (null = removal).
 *
 * A property write materializes and then drops a pending `trkn`/`disk` edit,
 * so only its own total survives in the written-value record; a rebuild then
 * replays the total against the file's original pair and loses the edit (I1).
 * Record the folded raw pair instead. A write that names the field itself
 * already records its own value and is skipped.
 */
export function foldedPairWrites(
  before: AtomEditLog,
  after: AtomEditLog,
  entries: Readonly<Record<string, readonly string[] | undefined>>,
): Map<string, readonly string[] | null> {
  const named = new Set(Object.keys(entries).map(canonicalField));
  const folded = new Map<string, readonly string[] | null>();
  for (const [atom, raw] of PAIR_RAW_FIELDS) {
    const edit = before.get(atom);
    if (edit === undefined || after.has(atom) || named.has(raw)) continue;
    folded.set(
      raw,
      edit.values.length === 0 ? null : [renderItemValue(atom, edit)],
    );
  }
  return folded;
}

/** Group raw freeform items by their full `----:mean:name` atom key. */
export function groupByAtom(
  items: readonly RawMP4FreeformItem[],
): Map<string, RawMP4FreeformItem[]> {
  const groups = new Map<string, RawMP4FreeformItem[]>();
  for (const item of items) {
    const atom = `----:${item.mean}:${item.name}`;
    const group = groups.get(atom);
    if (group === undefined) groups.set(atom, [item]);
    else group.push(item);
  }
  return groups;
}

/** Byte-exact equality of two same-atom value groups. */
export function sameGroup(
  a: readonly RawMP4FreeformItem[],
  b: readonly RawMP4FreeformItem[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    if (
      other === undefined ||
      item.type !== other.type ||
      item.value.length !== other.value.length
    ) {
      return false;
    }
    return item.value.every((byte, i) => byte === other.value[i]);
  });
}

/** The property entries a `setTagData` write records, with its pair rule. */
export interface BasicTagWrite {
  /** The values the write carried; `""`/`0` are clears. */
  readonly entries: Record<string, string[]>;
  /** A typed track clear also clears the sibling total. */
  readonly clearingTrack: boolean;
}

/** One typed setter value as its property entries (`""`/`0` are clears). */
function entryValue(value: string | number | undefined): string[] {
  if (typeof value === "number") return value > 0 ? [String(value)] : [];
  if (typeof value === "string" && value !== "") return [value];
  return [];
}

/**
 * The property entries a typed `tag()` setter records: numbers as decimal
 * strings, `""`/`0` as clears. A typed track clear removes the WHOLE pair, so
 * it extends to the pending total; without that clear the recorded total
 * outlives the cleared number and a rebuild replays it as `0/total`
 * (Emscripten's live `setTrack(0)` removes `trkn`).
 */
export function basicTagWriteEntries(
  data: Partial<BasicTagData>,
): BasicTagWrite {
  const entries: Record<string, string[]> = {};
  for (const key of Object.keys(data) as (keyof BasicTagData)[]) {
    const value = data[key];
    entries[key] = entryValue(value);
  }
  const clearingTrack = data.track !== undefined && data.track <= 0;
  if (clearingTrack) entries.totalTracks = [];
  return { entries, clearingTrack };
}
