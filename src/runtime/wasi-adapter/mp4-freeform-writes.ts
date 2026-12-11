/**
 * The freeform half of a WASI property write (ADR-010 decision 6): the
 * post-write list a write leaves behind.
 *
 * A text atom owned by a written field is replaced by the written value; a
 * text twin of a cleared field is deleted (rule (b), never for a typed
 * setter); a typed atom is replaced only by a non-empty write under its own
 * bare name or TagLib property key. A freeform-backed field with no owned atom
 * gains one under the property's canonical atom name.
 */

import type { RawMP4FreeformItem } from "../../types/tags.ts";
import {
  canonicalField,
  type PropertyWriteKind,
} from "../../taglib/mp4-atom-edits.ts";
import {
  atomDerivedField,
  atomFields,
  atomPropertyKey,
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

/** The field a TYPED atom is explicitly rewritten under, if any. */
function typedFieldWritten(
  atom: string,
  fields: ReadonlySet<string>,
  values: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  const parts = splitFreeformAtom(atom);
  if (parts === undefined) return undefined;
  const property = atomPropertyKey(atom) ?? parts.name;
  for (const name of [parts.name, property]) {
    const field = canonicalField(name);
    if (fields.has(field) && values.has(field)) return field;
  }
  return undefined;
}

/** The original write key that names a canonical field. */
function keyForField(
  entries: PropertyWriteEntries,
  field: string,
): string | undefined {
  return Object.keys(entries).find((key) => canonicalField(key) === field);
}

/** The freeform list a property write leaves behind. */
export function freeformAfterWrite(
  next: Record<string, unknown>,
  groups: ReadonlyMap<string, FreeformGroup>,
  write: FreeformWrite,
): RawMP4FreeformItem[] {
  const items = [...rawFreeformItems(next)];
  const fields = new Set(write.fields.map(canonicalField));
  const touched = new Set<string>();
  for (const [atom, group] of groups) {
    if (!atom.startsWith(MP4_FREEFORM_PREFIX)) continue;
    const parts = splitFreeformAtom(atom);
    if (parts === undefined) continue;
    if (atom === ADVISORY_ATOM) {
      // The advisory write removes every freeform ITUNESADVISORY atom.
      dropAtom(items, parts.mean, parts.name);
      continue;
    }
    let replacement: readonly string[] | undefined;
    if (group.typed) {
      const field = typedFieldWritten(atom, fields, write.values);
      if (field !== undefined) replacement = write.values.get(field) ?? [];
    } else {
      const owned = atomFields(atom, 1);
      const written = owned.find((field) => write.values.has(field));
      if (written !== undefined) {
        replacement = write.values.get(written) ?? [];
      } else {
        const derived = atomDerivedField(atom);
        const deleted =
          owned.some((field) => write.cleared.has(field)) ||
          (write.kind !== "typedSetter" &&
            derived !== undefined &&
            write.cleared.has(derived));
        if (deleted) replacement = [];
      }
    }
    // A deletion is the log's removal entry, not a raw-list edit: the read
    // overlays treat the atom as absent and the C++ replay removes it. Only a
    // replacement rewrites the raw list.
    if (replacement === undefined || replacement.length === 0) continue;
    dropAtom(items, parts.mean, parts.name);
    pushText(items, atom, replacement);
    for (const field of atomFields(atom, 1)) touched.add(field);
  }
  for (const [field, values] of write.values) {
    if (field === "itunesAdvisory" || touched.has(field)) continue;
    const key = keyForField(write.entries, field);
    if (key === undefined) continue;
    const atom = freeformAtomForProperty(key);
    if (atom === undefined || atom === ADVISORY_ATOM || groups.has(atom)) {
      continue;
    }
    const parts = splitFreeformAtom(atom);
    if (parts === undefined) continue;
    // A pending list removal dropped the atom from `groups` without touching
    // the raw list; the property write's creation must replace that stale copy.
    dropAtom(items, parts.mean, parts.name);
    pushText(items, atom, values);
  }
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
