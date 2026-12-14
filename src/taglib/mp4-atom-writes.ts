/**
 * Shared MP4 write helpers used by both backends (ADR-010): the raw freeform
 * group diff a list write records, the RATING atom the rating channel mirrors,
 * and the property entries a typed `tag()` setter records.
 *
 * Everything here is pure; the backends keep their own state and write paths.
 */

import type { BasicTagData, RawMP4FreeformItem } from "../types/tags.ts";

/** The RATING freeform atom the ratings channel writes. */
export const RATING_ATOM = "----:com.apple.iTunes:RATING";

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
      item.type !== other?.type ||
      item.value.length !== other?.value.length
    ) {
      return false;
    }
    return item.value.every((byte, i) => byte === other?.value[i]);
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
 * outlives the cleared number and a later write would produce `0/total`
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
