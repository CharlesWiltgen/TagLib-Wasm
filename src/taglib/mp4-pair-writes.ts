/**
 * Pair materialization for MP4 property writes (ADR-010 decision 6).
 *
 * `trkn`/`disk` are the one atom family a property write reads back: a pending
 * raw pair is folded into the property snapshot before the write applies, so
 * the replace-style PropertyMap save cannot destroy it. Only the raw pair
 * (`"n/t"`) is written and any staged sibling total is deleted; a pending
 * removal deletes the raw value, its numeric mirror and the total.
 */

import { mirrorForRawKey, stageRawWrite } from "../utils/mirror-fields.ts";
import { renderItemValue } from "./mp4-item-render.ts";
import type { AtomEditLog } from "./mp4-atom-edits.ts";

const PAIRS = [
  { atom: "trkn", raw: "trackNumber", total: "totalTracks" },
  { atom: "disk", raw: "discNumber", total: "totalDiscs" },
] as const;

/** Fold the pending raw pair into the snapshot; `fields` are canonical. */
export function materializeFields(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
  fields: Iterable<string>,
): Record<string, unknown> {
  const wanted = new Set(fields);
  const next = { ...tagData };
  for (const { atom, raw, total } of PAIRS) {
    if (!wanted.has(raw) && !wanted.has(total)) continue;
    const edit = log.get(atom);
    if (edit === undefined) continue;
    delete next[total];
    const mirror = mirrorForRawKey(raw);
    if (edit.values.length === 0) {
      delete next[raw];
      if (mirror !== undefined) delete next[mirror.numeric];
      continue;
    }
    const value = renderItemValue(atom, edit);
    if (mirror !== undefined) stageRawWrite(next, mirror, [value]);
    else next[raw] = [value];
  }
  return next;
}
