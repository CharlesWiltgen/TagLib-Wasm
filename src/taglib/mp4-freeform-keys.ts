/**
 * Write-key vocabulary for the MP4 property-write freeform effects: which
 * field a key names, the atoms a write produces, and its non-empty values by
 * field. Shared by both backends (ADR-010 decisions 6/10).
 */

import { fromTagLibKey, PROPERTIES } from "../constants/properties.ts";
import { canonicalField } from "./mp4-atom-edits.ts";
import { atomFields, MP4_FREEFORM_PREFIX } from "./mp4-atom-fields.ts";
import type { FreeformGroup } from "./mp4-atom-snapshot.ts";

/** The advisory byte as a freeform atom: never written through the map. */
export const ADVISORY_ATOM = `${MP4_FREEFORM_PREFIX}ITUNESADVISORY`;

/** Minimal PROPERTIES entry shape needed to classify a property's MP4 form. */
interface PropertyMetaLike {
  mappings?: { mp4?: unknown };
}

/**
 * The exact MP4 freeform atom a property write lands in, or `undefined` for a
 * standard item. TagLib writes a property with no MP4 mapping as
 * `----:com.apple.iTunes:<wireKey>`; one with a standard mapping ("©nam",
 * "trkn", ...) is not a freeform atom at all.
 */
export function freeformAtomForProperty(wireKey: string): string | undefined {
  if (wireKey.startsWith("_") || wireKey.startsWith("----:")) return undefined;
  const table = PROPERTIES as Record<string, PropertyMetaLike>;
  const meta = table[fromTagLibKey(wireKey)] ?? table[wireKey];
  const atom = meta?.mappings?.mp4;
  if (typeof atom === "string") {
    return atom.startsWith("----:") ? atom : undefined;
  }
  return `----:com.apple.iTunes:${wireKey}`;
}

export interface PropertyWriteEntries {
  readonly [key: string]: readonly string[] | undefined;
}

/** The original write key that names a canonical field. */
export function keyForField(
  entries: PropertyWriteEntries,
  field: string,
): string | undefined {
  return Object.keys(entries).find((key) => canonicalField(key) === field);
}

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
