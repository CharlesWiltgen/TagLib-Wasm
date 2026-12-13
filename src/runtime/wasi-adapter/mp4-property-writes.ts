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
import { pruneItemNames, type AtomEditState } from "./mp4-effective-state.ts";
import {
  applySpecialFields,
  recordWrittenValues,
} from "./mp4-property-specials.ts";
import * as basicSurface from "./property-surface.ts";
import { getMP4Item } from "./mp4-edit-reads.ts";
import {
  applyExactMp4Pair,
  stageMp4PairOperation,
  withMp4PairChanges,
} from "../../taglib/mp4-pair-intent.ts";
import {
  isPairComponentKey,
  pairUpdateFromEntries,
  PAIR_FAMILIES,
  type PairFamily,
  type PairWriteUpdate,
} from "../../utils/pair-intent.ts";
import type { Mp4PairChange } from "../../taglib/mp4-pair-intent.ts";

/** A property map with the pair components removed (they stage as slots). */
export function withoutPairEntries(
  entries: Readonly<Record<string, readonly string[] | undefined>>,
): Record<string, string[]> {
  const rest: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(entries)) {
    if (values === undefined || isPairComponentKey(key)) continue;
    rest[key] = [...values];
  }
  return rest;
}

/** One validated pair operation, not yet committed to the state. */
export interface StagedMp4Pair {
  readonly intent: AtomEditState["pairIntent"];
  readonly changes: readonly Mp4PairChange[];
}

/** Validate one pair operation BEFORE any other state changes (§A4). */
export function computeMp4PairUpdate(
  state: AtomEditState,
  update: PairWriteUpdate,
): StagedMp4Pair {
  return stageMp4PairOperation(
    state.pairIntent,
    state.mp4Baseline,
    update,
    (atom) => getMP4Item(state, atom),
  );
}

/** Commit a validated pair operation: slots and atom log together. */
export function commitMp4PairUpdate(
  state: AtomEditState,
  staged: StagedMp4Pair,
): void {
  state.pairIntent = staged.intent;
  state.atomEdits = withMp4PairChanges(state.atomEdits, staged.changes);
}

/** Stage one pair operation and write its resolved exact-atom edits LAST. */
export function stageMp4PairUpdate(
  state: AtomEditState,
  update: PairWriteUpdate,
): void {
  const families = PAIR_FAMILIES.filter(
    (family: PairFamily) => update[family] !== undefined,
  );
  if (families.length === 0) return;
  commitMp4PairUpdate(state, computeMp4PairUpdate(state, update));
}

/** Stage the pair components of a property map, atom edits last. */
function stageMp4Pairs(
  state: AtomEditState,
  entries: Readonly<Record<string, readonly string[] | undefined>>,
): void {
  stageMp4PairUpdate(state, pairUpdateFromEntries(entries));
}

export { applyExactMp4Pair };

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
  const rest: Partial<BasicTagData> = { ...data };
  delete rest.track;
  // Validate the whole candidate (including MP4 multiplicity/grammar) before
  // any field, slot or atom-log entry commits (plan §A4, review Critical A4).
  const staged =
    data.track === undefined
      ? undefined
      : computeMp4PairUpdate(
          state,
          data.track <= 0
            ? { track: { familyClear: true } }
            : { track: { number: [String(data.track)] } },
        );
  const { entries } = basicTagWriteEntries(rest);
  if (Object.keys(entries).length > 0) {
    const keys = Object.keys(entries);
    const kind: PropertyWriteKind =
      keys.length === 1 && keys[0] === "comment" ? "comment" : "typedSetter";
    applyPropertyWrite(state, { kind, entries }, (base) =>
      basicSurface.setBasicTagData(base, rest),
    );
  }
  if (staged !== undefined) commitMp4PairUpdate(state, staged);
}
