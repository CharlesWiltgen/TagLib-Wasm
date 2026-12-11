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

function clearedFields(
  outgoing: Readonly<Record<string, readonly string[] | undefined>>,
  fields: ReadonlySet<string>,
): Set<string> {
  const values = new Map<string, readonly string[]>();
  for (const [key, value] of Object.entries(outgoing)) {
    if (value !== undefined) values.set(canonicalField(key), value);
  }
  const cleared = new Set<string>();
  for (const field of fields) {
    const value = values.get(field);
    if (value === undefined || value.length === 0) cleared.add(field);
  }
  return cleared;
}

/**
 * The atoms a property write drops. Rule (a) drops every text atom owned by a
 * written field; rules (a)+(b) (the property map and the comment setter) also
 * drop text freeform twins of a field the write clears or omits. `[""]` is not
 * a clear; typed atoms are never dropped. The caller removes the returned keys
 * from the log and uses them as the read-side deletion overlay.
 */
export function propertyWriteDrops(
  log: AtomEditLog,
  write: PropertyWrite,
  atomTypes: ReadonlyMap<string, number>,
  outgoing: Readonly<Record<string, readonly string[] | undefined>> = {},
): ReadonlySet<string> {
  const fields = new Set(write.fields.map(canonicalField));
  const cleared =
    write.kind === "typedSetter"
      ? new Set<string>()
      : clearedFields(outgoing, fields);
  const twins = write.kind !== "typedSetter";
  const candidates = new Set([...log.keys(), ...atomTypes.keys()]);
  const drops = new Set<string>();
  for (const atom of candidates) {
    const type = log.get(atom)?.type ?? atomTypes.get(atom);
    if (atom.startsWith("----:") && type !== 1) continue;
    if (atomFields(atom, type).some((field) => fields.has(field))) {
      drops.add(atom);
      continue;
    }
    if (!twins || !atom.startsWith(MP4_FREEFORM_PREFIX) || type !== 1) continue;
    const derived = atomDerivedField(atom);
    if (derived !== undefined && cleared.has(derived)) drops.add(atom);
  }
  return drops;
}
