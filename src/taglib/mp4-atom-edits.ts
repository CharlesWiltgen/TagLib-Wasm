/**
 * The shared MP4 atom-edit log, property-write drops and pair materialization
 * (ADR-010 decisions 4 and 6).
 *
 * An edit is `{key, type, values}`; no values removes the exact atom, and the
 * log holds one entry per atom (last write wins), never a history. Everything
 * here is pure over a snapshot-shaped record so both backends and the unit
 * tests share it; Task 3 wires the WASI handle to these functions.
 *
 * The read overlays live in `mp4-atom-overlays.ts`/`mp4-atom-reads.ts` and are
 * re-exported here so consumers have one import.
 */

import { fromTagLibKey, toTagLibKey } from "../constants/properties.ts";
import {
  asciiUpper,
  atomDerivedField,
  atomFields,
  atomPropertyKey,
  atomsForField,
  MP4_FREEFORM_PREFIX,
  splitFreeformAtom,
} from "./mp4-atom-fields.ts";

export { getLyrics, overlayBasicTagData } from "./mp4-atom-reads.ts";
export { overlayPropertySurface } from "./mp4-atom-overlays.ts";

/** One exact-atom edit: no values removes the atom (ADR-010 decision 3). */
export interface AtomEdit {
  readonly key: string;
  readonly type: number;
  readonly values: readonly Uint8Array[];
}

export type AtomEditLog = ReadonlyMap<string, AtomEdit>;

export type PropertyWriteKind = "propertyMap" | "typedSetter" | "comment";

export interface PropertyWrite {
  readonly kind: PropertyWriteKind;
  readonly fields: readonly string[];
}

/** Record one edit, replacing it and moving it to the end (replay order). */
export function withAtomEdit(log: AtomEditLog, edit: AtomEdit): AtomEditLog {
  const next = new Map(log);
  next.delete(edit.key);
  next.set(edit.key, edit);
  return next;
}

/** The canonical field a wire or camel key names (aliases resolved). */
export const canonicalField = (field: string): string =>
  fromTagLibKey(toTagLibKey(field));

export { materializeFields } from "./mp4-pair-writes.ts";

/** The outgoing property map by canonical field, ignoring absent keys. */
function outgoingValues(
  outgoing: Readonly<Record<string, readonly string[] | undefined>>,
): Map<string, readonly string[]> {
  const values = new Map<string, readonly string[]>();
  for (const [key, value] of Object.entries(outgoing)) {
    if (value !== undefined) values.set(canonicalField(key), value);
  }
  return values;
}

function clearedFields(
  values: ReadonlyMap<string, readonly string[]>,
  fields: ReadonlySet<string>,
  emptyStringIsClear: boolean,
): Set<string> {
  const cleared = new Set<string>();
  for (const field of fields) {
    const value = values.get(field);
    if (
      value === undefined ||
      value.length === 0 ||
      (emptyStringIsClear && value.every((entry) => entry === ""))
    ) {
      cleared.add(field);
    }
  }
  return cleared;
}

/** The number/total fields a pair atom owns. */
const PAIR_FIELDS: Readonly<
  Record<string, readonly [number: string, total: string]>
> = {
  trkn: ["trackNumber", "totalTracks"],
  disk: ["discNumber", "totalDiscs"],
};

/**
 * A pair atom is deleted only when its number field is cleared and the write
 * gives its total no non-empty value: a total-only clear never deletes it, and
 * `{trackNumber: [], totalTracks: ["12"]}` still writes `0/12`.
 */
function pairDeleted(
  atom: string,
  cleared: ReadonlySet<string>,
  values: ReadonlyMap<string, readonly string[]>,
): boolean {
  const pair = PAIR_FIELDS[atom];
  if (pair === undefined) return false;
  const [number, total] = pair;
  if (!cleared.has(number)) return false;
  const totals = values.get(total);
  return totals === undefined || !totals.some((entry) => entry !== "");
}

/**
 * The canonical fields a property write clears: absent or empty values, and
 * for the typed setter also `[""]` (TagLib's `setTextItem("")` erases it).
 */
export function clearedPropertyFields(
  kind: PropertyWriteKind,
  fields: Iterable<string>,
  outgoing: Readonly<Record<string, readonly string[] | undefined>>,
): Set<string> {
  return clearedFields(
    outgoingValues(outgoing),
    new Set([...fields].map(canonicalField)),
    kind === "typedSetter",
  );
}

/**
 * Whether a TYPED freeform atom is explicitly rewritten: a non-empty value
 * under the atom's own upper-cased bare name or TagLib property key — the same
 * literal test as C++'s `freeform_property_written`. Alias resolution is
 * deliberately NOT applied: a `barcode` write names BARCODE, not UPC, so a
 * typed UPC spelling must survive it (taglib-6ubi.19 contract).
 *
 * A field TagLib stores on a standard 4CC (`title` -> `©nam`) never targets
 * this freeform atom: a typed `----:...:TITLE` twin must survive `title`
 * writes and clears (C1). Only a field whose atom is freeform (`barcode`)
 * replaces its typed spelling.
 */
export function writtenKeyForTypedAtom(
  atom: string,
  outgoing: Readonly<Record<string, readonly string[] | undefined>>,
): string | undefined {
  const parts = splitFreeformAtom(atom);
  if (parts === undefined) return undefined;
  const property = atomPropertyKey(atom) ?? parts.name;
  const names = new Set([parts.name, property].map(asciiUpper));
  for (const [key, values] of Object.entries(outgoing)) {
    if (!names.has(asciiUpper(toTagLibKey(key)))) continue;
    if (namedByStandardAtom(key)) continue;
    if (values?.some((value) => value !== "")) return key;
  }
  return undefined;
}

/** True when TagLib stores the key's field on a standard 4CC, not a freeform. */
function namedByStandardAtom(key: string): boolean {
  return atomsForField(canonicalField(key)).some(
    (atom) => !atom.startsWith("----:"),
  );
}

function typedAtomWritten(
  atom: string,
  outgoing: Readonly<Record<string, readonly string[] | undefined>>,
): boolean {
  return writtenKeyForTypedAtom(atom, outgoing) !== undefined;
}

/** What a property write does to the pending atom edits. */
export interface PropertyWriteDrops {
  /** Atoms the write supersedes: remove them from the pending log. */
  readonly replaced: ReadonlySet<string>;
  /** Atoms the write clears or omits: the read-side deletion overlay. */
  readonly deleted: ReadonlySet<string>;
}

/** Classify one pending atom for a property write. */
function classifyAtomDrop(
  atom: string,
  type: number | undefined,
  fields: ReadonlySet<string>,
  cleared: ReadonlySet<string>,
  values: ReadonlyMap<string, readonly string[]>,
  twins: boolean,
  outgoing: Readonly<Record<string, readonly string[] | undefined>>,
): { replaced: boolean; deleted: boolean } {
  if (atom.startsWith("----:") && type !== 1) {
    return { replaced: typedAtomWritten(atom, outgoing), deleted: false };
  }
  const owned = atomFields(atom, type);
  const derived =
    twins && atom.startsWith(MP4_FREEFORM_PREFIX) && type === 1
      ? atomDerivedField(atom)
      : undefined;
  const twinCleared = derived !== undefined && cleared.has(derived);
  const replaced = owned.some((field) => fields.has(field)) || twinCleared;
  const ownedDeleted =
    PAIR_FIELDS[atom] === undefined
      ? owned.some((field) => cleared.has(field))
      : pairDeleted(atom, cleared, values);
  return { replaced, deleted: ownedDeleted || twinCleared };
}

/**
 * The atoms a property write drops, split by use. `replaced` is every atom the
 * write supersedes (remove from the log). `deleted` is the subset the read
 * surface must treat as absent: only fields the write clears or omits (rule
 * (a) on those fields plus (b)), never an atom the write itself re-creates.
 *
 * A field is cleared when it is listed in `write.fields` and `outgoing` holds
 * no value for it or an empty list. `[""]` is a value, not a clear, and a field
 * the write does not list at all is untouched. `outgoing` is required so a
 * forgotten argument cannot silently clear every field. A typed setter's clear
 * is `[]`; it may also be passed as `[""]`, which is a clear only for the
 * typed setter kind (TagLib's `setTextItem("")` erases the atom).
 *
 * A pair atom (`trkn`/`disk`) is deleted only when its number field is cleared
 * and the write gives its total no non-empty value; a total-only clear keeps
 * it. A removal's recorded `type` is a placeholder: the file's type from
 * `atomTypes` decides whether it was text, so a text atom removed with type 0
 * still drops. Typed atoms are never dropped.
 */
export function propertyWriteDrops(
  log: AtomEditLog,
  write: PropertyWrite,
  atomTypes: ReadonlyMap<string, number>,
  outgoing: Readonly<Record<string, readonly string[] | undefined>>,
): PropertyWriteDrops {
  const fields = new Set(write.fields.map(canonicalField));
  const values = outgoingValues(outgoing);
  const cleared = clearedFields(values, fields, write.kind === "typedSetter");
  const twins = write.kind !== "typedSetter";
  const candidates = new Set([...log.keys(), ...atomTypes.keys()]);
  const replaced = new Set<string>();
  const deleted = new Set<string>();
  for (const atom of candidates) {
    const edit = log.get(atom);
    const type =
      edit !== undefined && edit.values.length > 0
        ? edit.type
        : atomTypes.get(atom);
    const drop = classifyAtomDrop(
      atom,
      type,
      fields,
      cleared,
      values,
      twins,
      outgoing,
    );
    if (drop.replaced) replaced.add(atom);
    if (drop.deleted) deleted.add(atom);
  }
  return { replaced, deleted };
}
