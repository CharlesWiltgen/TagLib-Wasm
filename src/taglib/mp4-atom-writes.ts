/**
 * Shared MP4 write helpers used by both backends: the exact-atom edits a raw
 * freeform-list write implies.
 *
 * Everything here is pure; the backends keep their own state and write paths.
 */

import type { RawMP4FreeformItem } from "../types/tags.ts";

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

/** One atom's value group changed between two raw freeform lists. */
export interface FreeformAtomEdit {
  readonly atom: string;
  readonly type: number;
  readonly values: Uint8Array[];
}

/** The exact-atom edits a full freeform-list write implies. */
export function freeformAtomEdits(
  previousItems: readonly RawMP4FreeformItem[],
  nextItems: readonly RawMP4FreeformItem[],
): FreeformAtomEdit[] {
  const previous = groupByAtom(previousItems);
  const next = groupByAtom(nextItems);
  const edits: FreeformAtomEdit[] = [];
  for (const atom of new Set([...previous.keys(), ...next.keys()])) {
    const was = previous.get(atom) ?? [];
    const now = next.get(atom) ?? [];
    if (sameGroup(was, now)) continue;
    const type = now[0]?.type ?? was[0]?.type ?? 1;
    edits.push({
      atom,
      type,
      values: now.map((item) => new Uint8Array(item.value)),
    });
  }
  return edits;
}
