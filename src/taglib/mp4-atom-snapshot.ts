/**
 * Snapshot accessors shared by the MP4 atom read overlays.
 *
 * Values always come from the property slot (a typed setter updates it but
 * never `_mp4Items`); `_mp4Items` decides existence. Task 3 must keep that
 * existence in step on every write path, including atom creation. Until then a
 * property slot no freeform twin can explain stands in for a missing entry.
 */

import type { RawMP4FreeformItem } from "../types/tags.ts";
import { fromTagLibKey } from "../constants/properties.ts";
import { atomDerivedField, MP4_FREEFORM_PREFIX } from "./mp4-atom-fields.ts";
import type { AtomEditLog } from "./mp4-atom-edits.ts";

const decode = new TextDecoder("utf-8", { ignoreBOM: true });

/** Decode one atom value as UTF-8 (the log carries raw bytes). */
export function decodeText(value: Uint8Array): string {
  return decode.decode(value);
}

/** The snapshot's exact standard atoms (`_mp4Items`). */
export function snapshotStandardItems(
  tagData: Record<string, unknown> | null,
): Record<string, { value?: string; property?: string }> {
  const items = tagData?._mp4Items;
  return typeof items === "object" && items !== null
    ? (items as Record<string, { value?: string; property?: string }>)
    : {};
}

/** The snapshot's typed freeform list (`_mp4Freeform`). */
export function snapshotFreeform(
  tagData: Record<string, unknown> | null,
): RawMP4FreeformItem[] {
  const items = tagData?._mp4Freeform;
  return Array.isArray(items) ? (items as RawMP4FreeformItem[]) : [];
}

/** Normalize a snapshot value to property strings; objects are absent. */
export function atomValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return [String(value)];
  }
  return [];
}

/** The property slot's values (`_mp4Items` never carries them for writes). */
export function storedSlot(
  tagData: Record<string, unknown> | null,
  property: string,
): string[] {
  return atomValues(tagData?.[fromTagLibKey(property)]);
}

/** One Apple freeform atom's post-edit values and whether it is typed. */
export interface FreeformGroup {
  values: string[];
  typed: boolean;
}

function sameValues(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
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
    if (item.type === 1) group.values.push(decodeText(item.value));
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
        ? { values: edit.values.map(decodeText), typed: false }
        : { values: [], typed: true },
    );
  }
  return groups;
}

/**
 * True when a freeform text atom (as read or edited) could be the source of a
 * property slot. A twin feeds the same property key, so such a slot does not
 * prove the standard atom exists.
 */
function twinExplains(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
  field: string,
  slot: readonly string[],
): boolean {
  for (const groups of [
    freeformGroups(tagData),
    freeformGroups(tagData, log),
  ]) {
    for (const [atom, group] of groups) {
      if (group.typed || !sameValues(group.values, slot)) continue;
      if (atomDerivedField(atom) === field) return true;
    }
  }
  return false;
}

/** Whether a standard atom exists in the post-write snapshot. */
export function standardAtomExists(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
  atom: string,
  property: string,
  field: string,
): boolean {
  const edit = log.get(atom);
  if (edit !== undefined) return edit.values.length > 0;
  if (snapshotStandardItems(tagData)[atom] !== undefined) return true;
  const slot = storedSlot(tagData, property);
  // A cleared slot holds "" (or [""]); it proves nothing.
  if (slot.every((value) => value === "")) return false;
  return !twinExplains(tagData, log, field, slot);
}
