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
import { mirrorForRawKey, stageRawWrite } from "../utils/mirror-fields.ts";
import {
  atomDerivedField,
  atomFields,
  MP4_FREEFORM_PREFIX,
} from "./mp4-atom-fields.ts";
import { renderItemValue } from "./mp4-item-render.ts";

export {
  hasExactAtom,
  getLyrics,
  overlayBasicTagData,
} from "./mp4-atom-reads.ts";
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

export function latestAtomEdit(
  log: AtomEditLog,
  key: string,
): AtomEdit | undefined {
  return log.get(key);
}

const canonicalField = (field: string): string =>
  fromTagLibKey(toTagLibKey(field));

const PAIRS = [
  { atom: "trkn", raw: "trackNumber", total: "totalTracks" },
  { atom: "disk", raw: "discNumber", total: "totalDiscs" },
] as const;

/**
 * Fold the pending raw pair into the snapshot before a property write reads it
 * (ADR-010 decision 6): only the raw pair is written and the staged sibling
 * total is deleted; a pending removal deletes the raw value, its mirror and
 * the total.
 */
export function materializeFields(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
  fields: Iterable<string>,
): Record<string, unknown> {
  const wanted = new Set([...fields].map(canonicalField));
  const next = { ...tagData };
  for (const { atom, raw, total } of PAIRS) {
    if (!wanted.has(raw) && !wanted.has(total)) continue;
    const edit = log.get(atom);
    if (edit === undefined) continue;
    delete next[total];
    const mirror = mirrorForRawKey(raw);
    if (edit.values.length === 0) {
      delete next[raw];
      if (mirror !== undefined) delete next[mirror.numeric];
      continue;
    }
    const value = renderItemValue(atom, edit);
    if (mirror !== undefined) stageRawWrite(next, mirror, [value]);
    else next[raw] = [value];
  }
  return next;
}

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

/** What a property write does to the pending atom edits. */
export interface PropertyWriteDrops {
  /** Atoms the write supersedes: remove them from the pending log. */
  readonly replaced: ReadonlySet<string>;
  /** Atoms the write clears or omits: the read-side deletion overlay. */
  readonly deleted: ReadonlySet<string>;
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
    if (atom.startsWith("----:") && type !== 1) continue;
    const owned = atomFields(atom, type);
    const derived =
      twins && atom.startsWith(MP4_FREEFORM_PREFIX) && type === 1
        ? atomDerivedField(atom)
        : undefined;
    const twinCleared = derived !== undefined && cleared.has(derived);
    if (owned.some((field) => fields.has(field)) || twinCleared) {
      replaced.add(atom);
    }
    const ownedDeleted =
      PAIR_FIELDS[atom] === undefined
        ? owned.some((field) => cleared.has(field))
        : pairDeleted(atom, cleared, values);
    if (ownedDeleted || twinCleared) deleted.add(atom);
  }
  return { replaced, deleted };
}
