/**
 * The property surface as if every pending atom edit had been applied
 * (ADR-010 decision 8).
 *
 * The overlay is computed from the post-write atom set with the fresh read's
 * derivation — canonical spelling wins, the pair renders as `n/t` — never by
 * assigning an edit's value to a field. Values come from the property slot;
 * `_mp4Items` decides existence (see `mp4-atom-snapshot.ts` for the Task 3
 * precondition). Typed freeform atoms have no property form; a foreign mean
 * never reaches the PropertyMap.
 */

import { fromTagLibKey, toTagLibKey } from "../constants/properties.ts";
import { mirrorForRawKey, stageRawWrite } from "../utils/mirror-fields.ts";
import {
  asciiUpper,
  atomPropertyKey,
  MP4_ATOM_PROPERTY,
} from "./mp4-atom-fields.ts";
import { renderItemValue } from "./mp4-item-render.ts";
import {
  freeformGroups,
  snapshotStandardItems,
  standardAtomExists,
  storedSlot,
} from "./mp4-atom-snapshot.ts";
import type { AtomEditLog } from "./mp4-atom-edits.ts";

interface Contribution {
  readonly wireKey: string;
  readonly field: string;
  readonly values: readonly string[];
  readonly atom: string;
}

function existingContribution(
  atom: string,
  property: string | undefined,
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
  affected: ReadonlySet<string>,
): Contribution | undefined {
  if (atom.startsWith("----:") || property === undefined) return undefined;
  const field = fromTagLibKey(property);
  if (!affected.has(field)) return undefined;
  const edit = log.get(atom);
  if (edit !== undefined) {
    return edit.values.length === 0
      ? undefined
      : {
          atom,
          wireKey: asciiUpper(property),
          field,
          values: [renderItemValue(atom, edit)],
        };
  }
  // An existing atom contributes even an empty slot: it still owns the
  // property key and suppresses a twin of the same field.
  return {
    atom,
    wireKey: asciiUpper(property),
    field,
    values: storedSlot(tagData, property),
  };
}

function missingContribution(
  atom: string,
  property: string,
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
  affected: ReadonlySet<string>,
  present: boolean,
): Contribution | undefined {
  if (atom.startsWith("----:") || present) return undefined;
  const field = fromTagLibKey(property);
  if (!affected.has(field)) return undefined;
  const edit = log.get(atom);
  if (edit !== undefined) {
    return edit.values.length > 0
      ? {
          atom,
          wireKey: asciiUpper(property),
          field,
          values: [renderItemValue(atom, edit)],
        }
      : undefined;
  }
  const values = storedSlot(tagData, property);
  if (
    values.length === 0 ||
    !standardAtomExists(tagData, log, atom, property, field)
  ) {
    return undefined;
  }
  return { atom, wireKey: asciiUpper(property), field, values };
}

function standardContributions(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
  affected: ReadonlySet<string>,
): Contribution[] {
  const out: Contribution[] = [];
  const items = snapshotStandardItems(tagData);
  for (const [atom, entry] of Object.entries(items)) {
    const contribution = existingContribution(
      atom,
      entry.property,
      tagData,
      log,
      affected,
    );
    if (contribution !== undefined) out.push(contribution);
  }
  // A property write or pending edit can provision an atom the raw map lacks.
  for (const [atom, property] of MP4_ATOM_PROPERTY) {
    const contribution = missingContribution(
      atom,
      property,
      tagData,
      log,
      affected,
      items[atom] !== undefined,
    );
    if (contribution !== undefined) out.push(contribution);
  }
  return out;
}

function freeformContributions(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
  affected: ReadonlySet<string>,
): Contribution[] {
  const out: Contribution[] = [];
  for (const [atom, group] of freeformGroups(tagData, log)) {
    if (group.typed) continue;
    const property = atomPropertyKey(atom);
    if (property === undefined) continue;
    const wireKey = asciiUpper(property);
    const field = fromTagLibKey(wireKey);
    if (!affected.has(field)) continue;
    out.push({ atom, wireKey, field, values: group.values });
  }
  return out;
}

/** The fields a pending edit can change a property slot for. */
function affectedFields(log: AtomEditLog): Set<string> {
  const affected = new Set<string>();
  for (const atom of log.keys()) {
    if (atom === "trkn") affected.add("totalTracks");
    if (atom === "disk") affected.add("totalDiscs");
    const property = atomPropertyKey(atom);
    if (property !== undefined) {
      affected.add(fromTagLibKey(asciiUpper(property)));
    }
  }
  return affected;
}

function compare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function winner(
  field: string,
  contributions: readonly Contribution[],
): Contribution | undefined {
  const canonicalWire = toTagLibKey(field);
  const canonical = contributions.filter((c) => c.wireKey === canonicalWire);
  if (canonical.length > 0) {
    // TagLib's item map is sorted by atom name; the last one wins the slot.
    const sorted = [...canonical].sort((a, b) => compare(a.atom, b.atom));
    return sorted.at(-1);
  }
  if (contributions.length === 0) return undefined;
  // TagLib's PropertyMap sorts its keys; the last alias spelling wins.
  const sorted = [...contributions].sort((a, b) =>
    compare(a.wireKey, b.wireKey),
  );
  return sorted.at(-1);
}

/** The property map as if every pending atom edit had been applied. */
export function overlayPropertySurface(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
): Record<string, unknown> {
  const next = { ...tagData };
  if (log.size === 0) return next;
  const affected = affectedFields(log);
  const contributions = new Map<string, Contribution[]>();
  for (const contribution of [
    ...standardContributions(tagData, log, affected),
    ...freeformContributions(tagData, log, affected),
  ]) {
    const list = contributions.get(contribution.field);
    if (list === undefined)
      contributions.set(contribution.field, [contribution]);
    else list.push(contribution);
  }
  for (const field of affected) {
    const best = winner(field, contributions.get(field) ?? []);
    const mirror = mirrorForRawKey(field);
    if (best === undefined) {
      delete next[field];
      if (mirror !== undefined) delete next[mirror.numeric];
      continue;
    }
    if (mirror !== undefined) stageRawWrite(next, mirror, best.values);
    else next[field] = [...best.values];
  }
  return next;
}
