/**
 * Snapshot accessors for the MP4 freeform groups the property planner reads.
 *
 * The write planner needs the file's Apple freeform atoms grouped by exact
 * name, with pending edits applied, to decide which atoms a property write
 * drops or creates. Values come from the snapshot's raw freeform list.
 */

import type { RawMP4FreeformItem } from "../types/tags.ts";
import { MP4_FREEFORM_PREFIX } from "./mp4-atom-fields.ts";
import type { AtomEditLog } from "./mp4-atom-edits.ts";

const decode = new TextDecoder("utf-8", { ignoreBOM: true });

/** The snapshot's typed freeform list (`_mp4Freeform`). */
function snapshotFreeform(
  tagData: Record<string, unknown> | null,
): RawMP4FreeformItem[] {
  const items = tagData?._mp4Freeform;
  return Array.isArray(items) ? (items as RawMP4FreeformItem[]) : [];
}

/** One Apple freeform atom's post-edit values and whether it is typed. */
export interface FreeformGroup {
  values: string[];
  typed: boolean;
}

/** Apple freeform atoms grouped by exact key; `log` applies pending edits. */
export function freeformGroups(
  tagData: Record<string, unknown> | null,
  log?: AtomEditLog,
): Map<string, FreeformGroup> {
  const groups = new Map<string, FreeformGroup>();
  for (const item of snapshotFreeform(tagData)) {
    if (item.mean !== "com.apple.iTunes") continue;
    const atom = `${MP4_FREEFORM_PREFIX}${item.name}`;
    const group = groups.get(atom) ?? { values: [], typed: false };
    if (item.type === 1) group.values.push(decode.decode(item.value));
    else group.typed = true;
    groups.set(atom, group);
  }
  if (log === undefined) return groups;
  for (const [atom, edit] of log) {
    if (!atom.startsWith(MP4_FREEFORM_PREFIX)) continue;
    if (edit.values.length === 0) {
      groups.delete(atom);
      continue;
    }
    groups.set(
      atom,
      edit.type === 1
        ? {
            values: edit.values.map((value) => decode.decode(value)),
            typed: false,
          }
        : { values: [], typed: true },
    );
  }
  return groups;
}
