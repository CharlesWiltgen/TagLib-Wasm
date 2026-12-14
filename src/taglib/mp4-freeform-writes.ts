/**
 * The freeform half of an MP4 property write (ADR-010 decisions 6/10): the
 * exact atom edits the write makes, shared by both backends.
 *
 * A text atom owned by a written field is replaced by the written value; a
 * text twin of a cleared field is deleted (rule (b), never for a typed
 * setter); a typed atom is replaced only by a non-empty write under its own
 * bare name or TagLib property key — the literal test, never alias-resolved.
 * A freeform-backed field with no owned atom gains one under the property's
 * canonical atom name; a field TagLib stores as a standard atom never does.
 */

import type { RawMP4FreeformItem } from "../types/tags.ts";
import {
  type AtomEdit,
  canonicalField,
  writtenKeyForTypedAtom,
  type PropertyWriteKind,
} from "./mp4-atom-edits.ts";
import {
  asciiUpper,
  atomDerivedField,
  atomFields,
  atomsForField,
  MP4_FREEFORM_PREFIX,
  splitFreeformAtom,
} from "./mp4-atom-fields.ts";
import type { FreeformGroup } from "./mp4-atom-snapshot.ts";
import { mp4FreeformAtomNames } from "../constants/properties.ts";

import {
  ADVISORY_ATOM,
  freeformAtomForProperty,
  keyForField,
  liveTextGroup,
  type PropertyWriteEntries,
} from "./mp4-freeform-keys.ts";
export { atomsProducedByWrite, valuesByField } from "./mp4-freeform-keys.ts";
export type { PropertyWriteEntries } from "./mp4-freeform-keys.ts";

const encoder = new TextEncoder();

/** What a property write changes in the freeform channel. */
export interface FreeformEffects {
  items: RawMP4FreeformItem[];
  /** Atom names the C++ name restore must produce (pending-only spellings). */
  names: string[];
  /** Exact atom edits the write makes; replayed LAST by the save. */
  edits: Map<string, AtomEdit>;
}

/** The parts of a write the freeform effects need. */
export interface FreeformWrite {
  readonly kind: PropertyWriteKind;
  readonly fields: readonly string[];
  readonly entries: PropertyWriteEntries;
  readonly cleared: ReadonlySet<string>;
  /** Non-empty values per canonical field. */
  readonly values: ReadonlyMap<string, readonly string[]>;
}

const atomOf = (item: RawMP4FreeformItem): string =>
  `----:${item.mean}:${item.name}`;

function dropAtom(
  items: RawMP4FreeformItem[],
  mean: string,
  name: string,
): void {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].mean === mean && items[i].name === name) items.splice(i, 1);
  }
}

function pushText(
  items: RawMP4FreeformItem[],
  atom: string,
  values: readonly string[],
): void {
  const parts = splitFreeformAtom(atom);
  if (parts === undefined) return;
  for (const value of values) {
    items.push({
      mean: parts.mean,
      name: parts.name,
      type: 1,
      value: encoder.encode(value),
    });
  }
}

/** The atom each written freeform field must land on after the write. */
function fieldTargets(
  groups: ReadonlyMap<string, FreeformGroup>,
  rawNames: ReadonlyMap<string, number>,
  write: FreeformWrite,
): Map<string, string> {
  const targets = new Map<string, string>();
  for (const field of write.values.keys()) {
    if (field === "itunesAdvisory") continue;
    if (atomsForField(field).some((atom) => !atom.startsWith("----:"))) {
      continue;
    }
    const key = keyForField(write.entries, field);
    if (key === undefined) continue;
    const canonical = freeformAtomForProperty(key);
    if (canonical === undefined || canonical === ADVISORY_ATOM) continue;
    // Reuse a live spelling only when it is the same name modulo case (the
    // C++ restore's own rule); an alias spelling (UPC for BARCODE) must be
    // replaced by the canonical atom (G2). Never reuse a case variant when the
    // facade supplies Apple's casing for this key (B1: ReplayGain/iTunNORM/
    // MusicBrainz/AcoustID) — the canonical spelling is the write target.
    const live = liveTextGroup(groups, rawNames, field);
    const reuse =
      live !== undefined &&
      asciiUpper(live) === asciiUpper(canonical) &&
      mp4FreeformAtomNames([key]).length === 0;
    targets.set(field, reuse ? live : canonical);
  }
  return targets;
}

/**
 * What one existing atom becomes after the write: the replacement values, or
 * `undefined` for no raw-list change. A non-target TEXT spelling is dropped
 * (G2); a typed atom the write produces becomes the written text (G3).
 */
function replacementFor(
  atom: string,
  group: FreeformGroup,
  write: FreeformWrite,
  targets: ReadonlyMap<string, string>,
  rawNames: ReadonlyMap<string, number>,
): readonly string[] | undefined {
  if (group.typed) {
    const key = writtenKeyForTypedAtom(atom, write.entries);
    return key === undefined ? undefined : (write.entries[key] ?? []);
  }
  const owned = atomFields(atom, 1);
  const written = owned.find((field) => write.values.has(field));
  if (written !== undefined) {
    const target = targets.get(written);
    if (target === undefined) {
      // The field is stored on a standard 4CC, so the write targets no
      // freeform atom: another spelling is deleted, never rewritten (M1).
      return [];
    }
    if (atom !== target) {
      // Another spelling of the field: the write replaces it (G2).
      return rawNames.get(atom) === 1 ? [] : undefined;
    }
    return write.values.get(written) ?? [];
  }
  const derived = atomDerivedField(atom);
  const deleted =
    owned.some((field) => write.cleared.has(field)) ||
    (write.kind !== "typedSetter" &&
      derived !== undefined &&
      write.cleared.has(derived));
  return deleted ? [] : undefined;
}

function dropOtherSpellings(
  effects: FreeformEffects,
  groups: ReadonlyMap<string, FreeformGroup>,
  rawNames: ReadonlyMap<string, number>,
  field: string,
  target: string,
): void {
  for (const [name, type] of rawNames) {
    if (type !== 1 || name === target) continue;
    if (!atomFields(name, 1).includes(field)) continue;
    const parts = splitFreeformAtom(name);
    if (parts === undefined) continue;
    dropAtom(effects.items, parts.mean, parts.name);
    if (!groups.has(name)) {
      effects.edits.set(name, { key: name, type: 1, values: [] });
    }
  }
}

function addTargetAtom(
  effects: FreeformEffects,
  groups: ReadonlyMap<string, FreeformGroup>,
  target: string,
  values: readonly string[],
): void {
  if (groups.has(target)) return;
  const parts = splitFreeformAtom(target);
  if (parts === undefined) return;
  dropAtom(effects.items, parts.mean, parts.name);
  pushText(effects.items, target, values);
  effects.edits.set(target, {
    key: target,
    type: 1,
    values: values.map((value) => encoder.encode(value)),
  });
}

function addCreatedField(
  effects: FreeformEffects,
  groups: ReadonlyMap<string, FreeformGroup>,
  rawNames: ReadonlyMap<string, number>,
  targets: ReadonlyMap<string, string>,
  write: FreeformWrite,
  field: string,
  values: readonly string[],
): void {
  const target = targets.get(field);
  if (target === undefined) return;
  const canonical = freeformAtomForProperty(
    keyForField(write.entries, field) ?? "",
  );
  // Every other raw TEXT spelling of the field is destroyed (G2); a stale one
  // also needs a pre-property-map removal (it is still on disk).
  dropOtherSpellings(effects, groups, rawNames, field, target);
  // A pending-only spelling needs the C++ name restore (G1: only while the
  // atom is not on disk; item/list writes prune stale names).
  if (
    target !== canonical &&
    canonical !== undefined &&
    !rawNames.has(target)
  ) {
    effects.names.push(target);
  }
  addTargetAtom(effects, groups, target, values);
}

function addCreated(
  effects: FreeformEffects,
  groups: ReadonlyMap<string, FreeformGroup>,
  rawNames: ReadonlyMap<string, number>,
  targets: ReadonlyMap<string, string>,
  write: FreeformWrite,
): void {
  for (const [field, values] of write.values) {
    addCreatedField(effects, groups, rawNames, targets, write, field, values);
  }
}

/** The freeform list a property write leaves behind, plus its atom edits. */
export function freeformAfterWrite(
  next: Record<string, unknown>,
  groups: ReadonlyMap<string, FreeformGroup>,
  write: FreeformWrite,
): FreeformEffects {
  const rawItems = next._mp4Freeform;
  const effects: FreeformEffects = {
    items: Array.isArray(rawItems)
      ? [...(rawItems as RawMP4FreeformItem[])]
      : [],
    names: [],
    edits: new Map(),
  };
  const { items, edits } = effects;
  const rawNames = new Map(items.map((item) => [atomOf(item), item.type]));
  const targets = fieldTargets(groups, rawNames, write);
  // The native rtng item owns advisory writes; the freeform atom is only
  // dropped when this write actually names ITUNESADVISORY. An unrelated
  // property write (or the empty map) must not delete a third-party atom.
  const namesAdvisory = write.fields.some(
    (field) => canonicalField(field) === "itunesAdvisory",
  );
  for (const [atom, group] of groups) {
    if (!atom.startsWith(MP4_FREEFORM_PREFIX)) continue;
    const parts = splitFreeformAtom(atom);
    if (parts === undefined) continue;
    if (atom === ADVISORY_ATOM) {
      if (!namesAdvisory) continue;
      // The advisory write removes every freeform ITUNESADVISORY atom.
      dropAtom(items, parts.mean, parts.name);
      edits.set(atom, { key: atom, type: 1, values: [] });
      continue;
    }
    const replacement = replacementFor(atom, group, write, targets, rawNames);
    if (replacement === undefined) continue;
    dropAtom(items, parts.mean, parts.name);
    if (replacement.length > 0) pushText(items, atom, replacement);
    edits.set(atom, {
      key: atom,
      type: 1,
      values: replacement.map((value) => encoder.encode(value)),
    });
  }
  addCreated(effects, groups, rawNames, targets, write);
  return effects;
}
