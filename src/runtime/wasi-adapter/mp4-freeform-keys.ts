/**
 * Write-key vocabulary for the WASI freeform effects: which field a key names,
 * the atoms a write produces, and its non-empty values by field.
 */

import { canonicalField } from "../../taglib/mp4-atom-edits.ts";
import { atomFields } from "../../taglib/mp4-atom-fields.ts";
import type { FreeformGroup } from "../../taglib/mp4-atom-snapshot.ts";
import { freeformAtomForProperty } from "./mp4-freeform.ts";

export interface PropertyWriteEntries {
  readonly [key: string]: readonly string[] | undefined;
}

/** The original write key that names a canonical field. */
export function liveTextGroup(
  groups: ReadonlyMap<string, FreeformGroup>,
  rawNames: ReadonlyMap<string, number>,
  field: string,
): string | undefined {
  for (const [name, group] of groups) {
    if (group.typed) continue;
    const rawType = rawNames.get(name);
    if (rawType !== undefined && rawType !== 1) continue;
    if (atomFields(name, 1).includes(field)) return name;
  }
  return undefined;
}

export function staleTextOwners(
  groups: ReadonlyMap<string, FreeformGroup>,
  rawNames: ReadonlyMap<string, number>,
  field: string,
): string[] {
  const stale: string[] = [];
  for (const [name, type] of rawNames) {
    if (type !== 1 || groups.has(name)) continue;
    if (atomFields(name, 1).includes(field)) stale.push(name);
  }
  return stale;
}

export function keyForField(
  entries: PropertyWriteEntries,
  field: string,
): string | undefined {
  return Object.keys(entries).find((key) => canonicalField(key) === field);
}

/** The exact atoms a write produces (the property map writes them itself). */
export function atomsProducedByWrite(
  entries: PropertyWriteEntries,
): Set<string> {
  const produced = new Set<string>();
  for (const [key, values] of Object.entries(entries)) {
    if (!(values ?? []).some((value) => value !== "")) continue;
    if (key.startsWith("----:")) produced.add(key);
    const atom = freeformAtomForProperty(key);
    if (atom !== undefined) produced.add(atom);
  }
  return produced;
}

/** Non-empty property values by canonical field. */
export function valuesByField(
  entries: PropertyWriteEntries,
): Map<string, readonly string[]> {
  const values = new Map<string, readonly string[]>();
  for (const [key, list] of Object.entries(entries)) {
    const nonEmpty = (list ?? []).filter((value) => value !== "");
    if (nonEmpty.length > 0) values.set(canonicalField(key), nonEmpty);
  }
  return values;
}
