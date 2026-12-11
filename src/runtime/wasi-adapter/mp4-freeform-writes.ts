/**
 * The freeform half of a WASI property write (ADR-010 decision 6): the
 * post-write list a write leaves behind.
 *
 * A text atom owned by a written field is replaced by the written value; a
 * text twin of a cleared field is deleted (rule (b), never for a typed
 * setter); a typed atom is replaced only by a non-empty write under its own
 * bare name or TagLib property key — the literal test, never alias-resolved.
 * A freeform-backed field with no owned atom gains one under the property's
 * canonical atom name; a field TagLib stores as a standard atom never does.
 */

import type { RawMP4FreeformItem } from "../../types/tags.ts";
import {
  canonicalField,
  writtenKeyForTypedAtom,
  type PropertyWriteKind,
} from "../../taglib/mp4-atom-edits.ts";
import {
  atomDerivedField,
  atomFields,
  atomsForField,
  MP4_FREEFORM_PREFIX,
  splitFreeformAtom,
} from "../../taglib/mp4-atom-fields.ts";
import type { FreeformGroup } from "../../taglib/mp4-atom-snapshot.ts";
import { freeformAtomForProperty } from "./mp4-freeform.ts";
import {
  ADVISORY_ATOM,
  encodeText,
  rawFreeformItems,
} from "./mp4-effective-state.ts";

/** What a property write changes in the freeform channel. */
export interface FreeformEffects {
  items: RawMP4FreeformItem[];
  /** Atom names the C++ name restore must produce (pending-only spellings). */
  names: string[];
  /** Stale on-disk atoms to remove BEFORE the property map is applied. */
  removals: string[];
}

import {
  keyForField,
  liveTextGroup,
  staleTextOwners,
  type PropertyWriteEntries,
} from "./mp4-freeform-keys.ts";

export {
  atomsProducedByWrite,
  valuesByField,
  type PropertyWriteEntries,
} from "./mp4-freeform-keys.ts";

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
      value: encodeText(value),
    });
  }
}

/**
 * Whether a raw atom (not a pending log edit) is owned by `field`: a pending
 * atom of the same field must not duplicate the captured on-disk name (M6).
 */
function rawTextOwner(
  rawNames: ReadonlyMap<string, number>,
  field: string,
): string | undefined {
  for (const [name, type] of rawNames) {
    // A typed atom is replaced solely by an explicit write under its own key.
    if (type === 1 && atomFields(name, 1).includes(field)) return name;
  }
  return undefined;
}

function rawOwner(
  groups: ReadonlyMap<string, FreeformGroup>,
  rawNames: ReadonlyMap<string, number>,
  field: string,
): string | undefined {
  // Only a TEXT raw atom still present after pending edits can carry the
  // written value; a typed atom is replaced solely by an explicit write.
  const owner = rawTextOwner(rawNames, field);
  return owner !== undefined && groups.has(owner) ? owner : undefined;
}

/**
 * What one existing atom becomes after the write: the replacement values, or
 * `undefined` for no raw-list change. A deletion is the log's removal entry,
 * not a raw edit.
 */
function replacementFor(
  atom: string,
  group: FreeformGroup,
  write: FreeformWrite,
  groups: ReadonlyMap<string, FreeformGroup>,
  rawNames: ReadonlyMap<string, number>,
): readonly string[] | undefined {
  if (group.typed) {
    const key = writtenKeyForTypedAtom(atom, write.entries);
    return key === undefined ? undefined : (write.entries[key] ?? []);
  }
  // The pending text edit overwrote an atom that is TYPED on disk: the
  // property write does not carry the old name; the write's own atom does.
  if (rawNames.get(atom) !== undefined && rawNames.get(atom) !== 1) {
    return undefined;
  }
  const owned = atomFields(atom, 1);
  const written = owned.find((field) => write.values.has(field));
  if (written !== undefined) {
    if (
      !rawNames.has(atom) &&
      rawOwner(groups, rawNames, written) !== undefined
    ) {
      return undefined;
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

function addCreated(
  effects: FreeformEffects,
  groups: ReadonlyMap<string, FreeformGroup>,
  rawNames: ReadonlyMap<string, number>,
  write: FreeformWrite,
): void {
  for (const [field, values] of write.values) {
    if (field === "itunesAdvisory") continue;
    // Never invent a freeform atom for a field TagLib stores as a standard
    // atom (`year` → ©day, `track` → trkn, `LYRICS` → ©lyr, ...).
    if (atomsForField(field).some((atom) => !atom.startsWith("----:"))) {
      continue;
    }
    const key = keyForField(write.entries, field);
    if (key === undefined) continue;
    const canonical = freeformAtomForProperty(key);
    if (canonical === undefined || canonical === ADVISORY_ATOM) continue;
    // A LIVE spelling (raw or pending-only) carries the field: reuse its name
    // instead of adding a twin, and let the C++ name restore produce it when
    // it exists only in the log (M6).
    const live = liveTextGroup(groups, rawNames, field);
    const target = live ?? canonical;
    if (live === undefined && groups.has(canonical)) continue;
    const stale = staleTextOwners(groups, rawNames, field);
    for (const name of stale) {
      const parts = splitFreeformAtom(name);
      if (parts === undefined) continue;
      dropAtom(effects.items, parts.mean, parts.name);
      // The atom is still on disk; remove it BEFORE the property map so the
      // map cannot capture and restore it over the written value.
      effects.removals.push(name);
    }
    if (live !== undefined && target !== canonical) effects.names.push(target);
    const parts = splitFreeformAtom(target);
    if (parts === undefined) continue;
    dropAtom(effects.items, parts.mean, parts.name);
    pushText(effects.items, target, values);
  }
}

/** The freeform list a property write leaves behind. */
export function freeformAfterWrite(
  next: Record<string, unknown>,
  groups: ReadonlyMap<string, FreeformGroup>,
  write: FreeformWrite,
): FreeformEffects {
  const effects: FreeformEffects = {
    items: [...rawFreeformItems(next)],
    names: [],
    removals: [],
  };
  const { items } = effects;
  const rawNames = new Map(items.map((item) => [atomOf(item), item.type]));
  for (const [atom, group] of groups) {
    if (!atom.startsWith(MP4_FREEFORM_PREFIX)) continue;
    const parts = splitFreeformAtom(atom);
    if (parts === undefined) continue;
    if (atom === ADVISORY_ATOM) {
      // The advisory write removes every freeform ITUNESADVISORY atom.
      dropAtom(items, parts.mean, parts.name);
      continue;
    }
    const replacement = replacementFor(atom, group, write, groups, rawNames);
    if (replacement === undefined || replacement.length === 0) continue;
    dropAtom(items, parts.mean, parts.name);
    pushText(items, atom, replacement);
  }
  addCreated(effects, groups, rawNames, write);
  return effects;
}
