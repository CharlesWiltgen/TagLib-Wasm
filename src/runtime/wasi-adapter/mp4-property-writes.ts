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
  clearedPropertyFields,
  materializeFields,
  propertyWriteDrops,
  type AtomEdit as Edit,
  type PropertyWriteKind,
} from "../../taglib/mp4-atom-edits.ts";
import {
  atomDerivedField,
  atomFields,
  atomsForField,
  MP4_ATOM_PROPERTY,
  MP4_FREEFORM_PREFIX,
} from "../../taglib/mp4-atom-fields.ts";
import {
  freeformGroups,
  snapshotStandardItems,
  storedSlot,
  type FreeformGroup,
} from "../../taglib/mp4-atom-snapshot.ts";
import {
  encodeText,
  pruneItemNames,
  setAtomEdit,
  syncRatingsFromAtom,
  type AtomEditState,
} from "./mp4-effective-state.ts";
import {
  atomsProducedByWrite,
  freeformAfterWrite,
  valuesByField,
  type PropertyWriteEntries,
} from "./mp4-freeform-writes.ts";
import {
  applySpecialFields,
  recordWrittenValues,
} from "./mp4-property-specials.ts";
import * as basicSurface from "./property-surface.ts";

export interface PropertyWriteSpec {
  readonly kind: PropertyWriteKind;
  readonly entries: PropertyWriteEntries;
}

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
 * Removals for atoms a pending text edit overwrote although they are TYPED on
 * disk (I3): the live reference destroyed them, and the property write owns
 * the field — but never the atom the write itself produces (N1).
 */
function typedRemovalsAfterWrite(
  state: AtomEditState,
  replaced: ReadonlySet<string>,
  types: ReadonlyMap<string, number>,
  spec: PropertyWriteSpec,
): Map<string, Edit> {
  const produced = atomsProducedByWrite(spec.entries);
  const removals = new Map<string, Edit>();
  for (const atom of replaced) {
    const pending = state.atomEdits.get(atom);
    const diskType = types.get(atom);
    if (
      pending?.values.length &&
      diskType !== undefined &&
      diskType !== 1 &&
      !produced.has(atom)
    ) {
      removals.set(atom, { key: atom, type: diskType, values: [] });
    }
  }
  return removals;
}

/** The rewritten log: superseded edits dropped, deleted atoms removed. */
function logAfterWrite(
  state: AtomEditState,
  spec: PropertyWriteSpec,
  cleared: ReadonlySet<string>,
  groups: ReadonlyMap<string, FreeformGroup>,
): Map<string, Edit> {
  const types = new Map<string, number>();
  for (const item of (state.tagData?._mp4Freeform as
    | { mean: string; name: string; type: number }[]
    | undefined) ?? []) {
    // The full atom: a foreign same-name atom is a different atom (I2).
    types.set(`----:${item.mean}:${item.name}`, item.type);
  }
  const drops = propertyWriteDrops(
    state.atomEdits,
    { kind: spec.kind, fields: Object.keys(spec.entries) },
    types,
    spec.entries,
  );
  const log = new Map(state.atomEdits);
  const typedRemovals = typedRemovalsAfterWrite(
    state,
    drops.replaced,
    types,
    spec,
  );
  for (const atom of drops.replaced) log.delete(atom);
  for (const [atom, edit] of typedRemovals) log.set(atom, edit);
  for (const atom of drops.deleted) {
    log.set(atom, {
      key: atom,
      type: types.get(atom) ?? 1,
      values: [],
    });
  }
  if (spec.kind !== "typedSetter") return log;
  // ADR-010 decision 2: a typed setter removes only the standard atom. An
  // unowned text twin of a cleared field is re-asserted so the full-map save
  // cannot delete it.
  for (const [atom, group] of groups) {
    if (group.typed || !atom.startsWith(MP4_FREEFORM_PREFIX)) continue;
    if (atomFields(atom, 1).length > 0) continue;
    const derived = atomDerivedField(atom);
    if (derived === undefined || !cleared.has(derived)) continue;
    log.set(atom, { key: atom, type: 1, values: group.values.map(encodeText) });
  }
  return log;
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
  const cleared = clearedPropertyFields(spec.kind, fields, spec.entries);
  const groups = freeformGroups(state.tagData, state.atomEdits);
  const log = logAfterWrite(state, spec, cleared, groups);
  // Fold the PRE-write log's pending pair: a removal must delete the raw
  // value (and its mirror) even though the write supersedes the log entry.
  const base = materializeFields(
    state.tagData,
    state.atomEdits,
    fields.map(canonicalField),
  );
  const next = applySurface(base);
  const effects = freeformAfterWrite(next, groups, {
    kind: spec.kind,
    fields,
    entries: spec.entries,
    cleared,
    values: valuesByField(spec.entries),
  });
  state.atomEdits = log;
  const next2: Record<string, unknown> = {
    ...next,
    _mp4Freeform: effects.items,
    _mp4Items: standardItemsAfterWrite(next, fields),
  };
  if (effects.names.length > 0) {
    next2._mp4ItemNames = [
      ...new Set([
        ...((next._mp4ItemNames as string[] | undefined) ?? []),
        ...effects.names,
      ]),
    ];
  }
  if (effects.removals.length > 0) {
    next2._mp4ItemRemovals = [
      ...new Set([
        ...((next._mp4ItemRemovals as string[] | undefined) ?? []),
        ...effects.removals,
      ]),
    ];
  }
  state.tagData = next2;
  applySpecialFields(state, spec.entries, cleared);
  recordWrittenValues(state, spec.entries, cleared, spec.kind);
  // A property write can clear a field, so a pending-only name must expire
  // here too (G1: the property-map clear path).
  pruneItemNames(state);
}

/** The typed `tag()` setters: values are strings or numbers, ""/0 clear. */
export function applyBasicWrite(
  state: AtomEditState,
  data: Partial<BasicTagData>,
): void {
  const entries: Record<string, readonly string[]> = {};
  for (const key of Object.keys(data) as (keyof BasicTagData)[]) {
    const value = data[key];
    entries[key] =
      typeof value === "number" && value > 0
        ? [String(value)]
        : typeof value === "string" && value !== ""
          ? [value]
          : [];
  }
  // A typed track clear is a clear of the WHOLE pair: a staged total left
  // behind would fold back as `0/total` and disagree with Emscripten's live
  // setTrack(0) (which removes trkn).
  const clearingTrack = data.track !== undefined && data.track <= 0;
  if (clearingTrack) entries.totalTracks = [];
  const keys = Object.keys(entries);
  const kind: PropertyWriteKind =
    keys.length === 1 && keys[0] === "comment" ? "comment" : "typedSetter";
  applyPropertyWrite(state, { kind, entries }, (base) => {
    const next = basicSurface.setBasicTagData(base, data);
    if (clearingTrack) delete next.totalTracks;
    return next;
  });
}
