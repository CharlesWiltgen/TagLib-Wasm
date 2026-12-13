/**
 * The property-write plan shared by both backends (ADR-010 decisions 6/10).
 *
 * A property write changes two things: the written property fields (applied
 * through the per-field MP4 primitive) and an exact-atom delta (the atom-edit
 * log replayed LAST). This module computes the log delta — superseded pending
 * edits dropped, cleared atoms removed, freeform effects turned into exact
 * atom edits — without applying anything, so the WASI handle and the
 * Emscripten live handle share one model.
 */

import {
  clearedPropertyFields,
  propertyWriteDrops,
  withAtomEdit,
  type AtomEdit,
  type AtomEditLog,
  type PropertyWriteKind,
} from "./mp4-atom-edits.ts";
import {
  atomDerivedField,
  atomFields,
  MP4_FREEFORM_PREFIX,
} from "./mp4-atom-fields.ts";
import { freeformGroups, type FreeformGroup } from "./mp4-atom-snapshot.ts";
import { foldedPairWrites } from "./mp4-atom-writes.ts";
import {
  atomsProducedByWrite,
  freeformAfterWrite,
  valuesByField,
  type FreeformEffects,
  type PropertyWriteEntries,
} from "./mp4-freeform-writes.ts";

const encoder = new TextEncoder();

export interface PropertyWriteSpec {
  readonly kind: PropertyWriteKind;
  readonly entries: PropertyWriteEntries;
}

/** Everything one property write changes, computed from the pre-write state. */
export interface PlannedPropertyWrite {
  readonly log: AtomEditLog;
  readonly folded: Map<string, readonly string[] | null>;
  readonly cleared: Set<string>;
  readonly effects: FreeformEffects;
}

/**
 * Removals for atoms a pending text edit overwrote although they are TYPED on
 * disk (I3): the live reference destroyed them, and the property write owns
 * the field — but never the atom the write itself produces (N1).
 */
function typedRemovalsAfterWrite(
  atomEdits: AtomEditLog,
  replaced: ReadonlySet<string>,
  types: ReadonlyMap<string, number>,
  spec: PropertyWriteSpec,
): Map<string, AtomEdit> {
  const produced = atomsProducedByWrite(spec.entries);
  const removals = new Map<string, AtomEdit>();
  for (const atom of replaced) {
    const pending = atomEdits.get(atom);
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
  tagData: Record<string, unknown> | null,
  atomEdits: AtomEditLog,
  spec: PropertyWriteSpec,
  cleared: ReadonlySet<string>,
  groups: ReadonlyMap<string, FreeformGroup>,
): Map<string, AtomEdit> {
  const types = new Map<string, number>();
  for (const item of (tagData?._mp4Freeform as
    | { mean: string; name: string; type: number }[]
    | undefined) ?? []) {
    // The full atom: a foreign same-name atom is a different atom (I2).
    types.set(`----:${item.mean}:${item.name}`, item.type);
  }
  const drops = propertyWriteDrops(
    atomEdits,
    { kind: spec.kind, fields: Object.keys(spec.entries) },
    types,
    spec.entries,
  );
  const log = new Map(atomEdits);
  const typedRemovals = typedRemovalsAfterWrite(
    atomEdits,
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
    log.set(atom, {
      key: atom,
      type: 1,
      values: group.values.map((value) => encoder.encode(value)),
    });
  }
  return log;
}

/**
 * Plan one property write over the atom-edit log without applying it. The
 * written freeform effects ride the SAME log, so a save replays one
 * exact-atom delta on both backends; nothing is written through a
 * replace-style freeform list.
 */
export function planPropertyWrite(
  tagData: Record<string, unknown> | null,
  atomEdits: AtomEditLog,
  spec: PropertyWriteSpec,
): PlannedPropertyWrite {
  const fields = Object.keys(spec.entries);
  const cleared = clearedPropertyFields(spec.kind, fields, spec.entries);
  const groups = freeformGroups(tagData, atomEdits);
  let log: AtomEditLog = logAfterWrite(
    tagData,
    atomEdits,
    spec,
    cleared,
    groups,
  );
  // A total write drops the pending pair edit; keep the folded raw pair so a
  // rebuild does not replay the total against the file's original pair (I1).
  const folded = foldedPairWrites(atomEdits, log, spec.entries);
  const effects = freeformAfterWrite(tagData ?? {}, groups, {
    kind: spec.kind,
    fields,
    entries: spec.entries,
    cleared,
    values: valuesByField(spec.entries),
  });
  for (const edit of effects.edits.values()) log = withAtomEdit(log, edit);
  // A pending exact-atom REMOVAL survives a property write that does not
  // re-assert that exact atom. The live handle applied the removal eagerly, so
  // only the log carries it into a reconstruction; dropping it there kept the
  // file's original atom and duplicated its property twin (remove "Mood" then
  // write mood -> MOOD plus a stale Mood).
  for (const [atom, edit] of atomEdits) {
    if (
      edit.values.length === 0 &&
      !log.has(atom) &&
      !effects.edits.has(atom)
    ) {
      log = withAtomEdit(log, edit);
    }
  }
  return { log, folded, cleared, effects };
}
