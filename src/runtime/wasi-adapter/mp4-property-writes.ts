/**
 * The WASI property-write hook (ADR-010 decisions 6/7/9): a property write that
 * supersedes a pending atom edit removes it from the log, and the read state
 * becomes the post-write one — the freeform list the write leaves behind, and
 * the exact `_mp4Items` entries the read overlays need.
 *
 * Ordering is the contract's: the pending raw pair is folded into the property
 * snapshot BEFORE the write applies, then the log is updated, then the write
 * runs, then the freeform list and standard-atom existence follow.
 */

import type { BasicTagData } from "../../types/tags.ts";
import type { RawMP4ItemEntry } from "./tag-keys.ts";
import {
  canonicalField,
  materializeFields,
  type PropertyWriteKind,
} from "../../taglib/mp4-atom-edits.ts";
import {
  atomsForField,
  MP4_ATOM_PROPERTY,
} from "../../taglib/mp4-atom-fields.ts";
import { basicTagWriteEntries } from "../../taglib/mp4-atom-writes.ts";
import {
  snapshotStandardItems,
  storedSlot,
} from "../../taglib/mp4-atom-snapshot.ts";
import {
  planPropertyWrite,
  type PropertyWriteSpec,
} from "../../taglib/mp4-property-plan.ts";
import {
  pruneItemNames,
  setAtomEdit,
  syncRatingsFromAtom,
  type AtomEditState,
} from "./mp4-effective-state.ts";
import {
  applySpecialFields,
  recordWrittenValues,
} from "./mp4-property-specials.ts";
import * as basicSurface from "./property-surface.ts";

/** Re-exported so the WASI call sites keep one import site. */
export type { PropertyWriteSpec } from "../../taglib/mp4-property-plan.ts";

/**
 * Keep `_mp4Items` existence in step with a property write (the read overlays
 * decide existence from it): a created field gains an entry, a cleared field
 * loses one. A pair keeps its entry unless its NUMBER slot is gone.
 */
function standardItemsAfterWrite(
  next: Record<string, unknown>,
  fields: Iterable<string>,
): Record<string, RawMP4ItemEntry> {
  const items = { ...snapshotStandardItems(next) } as Record<
    string,
    RawMP4ItemEntry
  >;
  for (const field of new Set([...fields].map(canonicalField))) {
    for (const atom of atomsForField(field)) {
      if (atom.startsWith("----:") || atom === "rtng") continue;
      const property = MP4_ATOM_PROPERTY.get(atom);
      if (property === undefined) continue;
      const present = storedSlot(next, property).some((v) => v !== "");
      if (present) {
        items[atom] ??= { value: "", property };
      } else {
        delete items[atom];
      }
    }
  }
  return items;
}

/**
 * Apply one property write over the atom-edit log. `applySurface` performs the
 * write itself on the pair-materialized snapshot it receives.
 */
export function applyPropertyWrite(
  state: AtomEditState,
  spec: PropertyWriteSpec,
  applySurface: (base: Record<string, unknown>) => Record<string, unknown>,
): void {
  const fields = Object.keys(spec.entries);
  const plan = planPropertyWrite(state.tagData, state.atomEdits, spec);
  // Fold the PRE-write log's pending pair: a removal must delete the raw
  // value (and its mirror) even though the write supersedes the log entry.
  const base = materializeFields(
    state.tagData,
    state.atomEdits,
    fields.map(canonicalField),
  );
  const next = applySurface(base);
  state.atomEdits = plan.log;
  const next2: Record<string, unknown> = {
    ...next,
    _mp4Freeform: plan.effects.items,
    _mp4Items: standardItemsAfterWrite(next, fields),
  };
  if (plan.effects.names.length > 0) {
    next2._mp4ItemNames = [
      ...new Set([
        ...((next._mp4ItemNames as string[] | undefined) ?? []),
        ...plan.effects.names,
      ]),
    ];
  }
  state.tagData = next2;
  applySpecialFields(state, spec.entries, plan.cleared);
  recordWrittenValues(state, spec.entries, plan.cleared);
  for (const [field, values] of plan.folded) {
    state.writtenFields.set(field, values);
  }
  // A property write can clear a field, so a pending-only name must expire
  // here too (G1: the property-map clear path).
  pruneItemNames(state);
}

/** The typed `tag()` setters: values are strings or numbers, ""/0 clear. */
export function applyBasicWrite(
  state: AtomEditState,
  data: Partial<BasicTagData>,
): void {
  const { entries, clearingTrack } = basicTagWriteEntries(data);
  const keys = Object.keys(entries);
  const kind: PropertyWriteKind =
    keys.length === 1 && keys[0] === "comment" ? "comment" : "typedSetter";
  applyPropertyWrite(state, { kind, entries }, (base) => {
    const next = basicSurface.setBasicTagData(base, data);
    if (clearingTrack) delete next.totalTracks;
    return next;
  });
}
