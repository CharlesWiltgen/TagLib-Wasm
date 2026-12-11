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

export interface PropertyWriteEntries {
  readonly [key: string]: readonly string[] | undefined;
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
      value: encodeText(value),
    });
  }
}

/** The original write key that names a canonical field. */
function keyForField(
  entries: PropertyWriteEntries,
  field: string,
): string | undefined {
  return Object.keys(entries).find((key) => canonicalField(key) === field);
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
  items: RawMP4FreeformItem[],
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
    // A LIVE captured spelling of the field carries the value (M6): reuse its
    // exact atom name rather than adding a twin. A captured name the pending
    // edits removed is gone on disk too, so the write uses the canonical atom.
    const captured = rawOwner(groups, rawNames, field);
    const atom = captured ?? canonical;
    if (captured === undefined && groups.has(canonical)) continue;
    for (const [name, type] of rawNames) {
      const parts = splitFreeformAtom(name);
      if (parts === undefined) continue;
      if (type === 1 && atomFields(name, 1).includes(field)) {
        dropAtom(items, parts.mean, parts.name);
      }
    }
    const parts = splitFreeformAtom(atom);
    if (parts === undefined) continue;
    pushText(items, atom, values);
  }
}

/** The freeform list a property write leaves behind. */
export function freeformAfterWrite(
  next: Record<string, unknown>,
  groups: ReadonlyMap<string, FreeformGroup>,
  write: FreeformWrite,
): RawMP4FreeformItem[] {
  const items = [...rawFreeformItems(next)];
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
  addCreated(items, groups, rawNames, write);
  return items;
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
