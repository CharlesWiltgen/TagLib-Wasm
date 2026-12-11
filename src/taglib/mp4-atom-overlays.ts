/**
 * The property surface as if every pending atom edit had been applied
 * (ADR-010 decision 8).
 *
 * The overlay is computed from the post-write atom set with the fresh read's
 * derivation — canonical spelling wins, the pair renders as `n/t` — never by
 * assigning an edit's value to a field. Typed freeform atoms have no property
 * form; a foreign mean never reaches the PropertyMap.
 */

import type { RawMP4FreeformItem } from "../types/tags.ts";
import { fromTagLibKey, toTagLibKey } from "../constants/properties.ts";
import { mirrorForRawKey, stageRawWrite } from "../utils/mirror-fields.ts";
import {
  asciiUpper,
  atomPropertyKey,
  MP4_FREEFORM_PREFIX,
} from "./mp4-atom-fields.ts";
import { renderItemValue } from "./mp4-item-render.ts";
import type { AtomEditLog } from "./mp4-atom-edits.ts";

const decode = new TextDecoder();

/** Decode one atom value as UTF-8 (the log carries raw bytes). */
export function decodeText(value: Uint8Array): string {
  return decode.decode(value);
}

/** The snapshot's exact standard atoms (`_mp4Items`). */
export function snapshotStandardItems(
  tagData: Record<string, unknown> | null,
): Record<string, { value?: string; property?: string }> {
  const items = tagData?._mp4Items;
  return typeof items === "object" && items !== null
    ? (items as Record<string, { value?: string; property?: string }>)
    : {};
}

/** The snapshot's typed freeform list (`_mp4Freeform`). */
export function snapshotFreeform(
  tagData: Record<string, unknown> | null,
): RawMP4FreeformItem[] {
  const items = tagData?._mp4Freeform;
  return Array.isArray(items) ? (items as RawMP4FreeformItem[]) : [];
}

/** Normalize a snapshot value to property strings; objects are absent. */
export function atomValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return [String(value)];
  }
  return [];
}

interface Contribution {
  readonly wireKey: string;
  readonly field: string;
  readonly values: readonly string[];
  readonly atom: string;
}

function storedSlot(
  tagData: Record<string, unknown> | null,
  property: string,
): string[] {
  return atomValues(tagData?.[fromTagLibKey(property)]);
}

function standardContributions(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
  affected: ReadonlySet<string>,
): Contribution[] {
  const out: Contribution[] = [];
  const items = snapshotStandardItems(tagData);
  for (const [atom, entry] of Object.entries(items)) {
    if (atom.startsWith("----:")) continue;
    if (atom === "rtng") {
      if (!affected.has("itunesAdvisory")) continue;
      const edit = log.get(atom);
      const values =
        edit === undefined
          ? atomValues(tagData?.itunesAdvisory)
          : edit.values.length === 0
            ? []
            : [renderItemValue(atom, edit)];
      if (values.length > 0) {
        out.push({
          atom,
          wireKey: "ITUNESADVISORY",
          field: "itunesAdvisory",
          values,
        });
      }
      continue;
    }
    const property = entry.property;
    if (property === undefined) continue;
    const field = fromTagLibKey(property);
    if (!affected.has(field)) continue;
    const edit = log.get(atom);
    let values: string[];
    if (edit !== undefined) {
      if (edit.values.length === 0) continue;
      values = [renderItemValue(atom, edit)];
    } else {
      values = storedSlot(tagData, property);
      if (values.length === 0 && entry.value) values = [entry.value];
    }
    out.push({ atom, wireKey: asciiUpper(property), field, values });
  }
  // A pending edit can create an atom the snapshot does not have.
  const present = new Set(Object.keys(items));
  for (const [atom, edit] of log) {
    if (atom.startsWith("----:") || present.has(atom)) continue;
    if (edit.values.length === 0) continue;
    const property = atom === "rtng" ? "ITUNESADVISORY" : atomPropertyKey(atom);
    if (property === undefined) continue;
    const field = fromTagLibKey(property);
    if (!affected.has(field)) continue;
    out.push({
      atom,
      wireKey: asciiUpper(property),
      field,
      values: [renderItemValue(atom, edit)],
    });
  }
  return out;
}

function freeformContributions(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
  affected: ReadonlySet<string>,
): Contribution[] {
  const groups = new Map<string, { values: string[]; typed: boolean }>();
  for (const item of snapshotFreeform(tagData)) {
    if (item.mean !== "com.apple.iTunes") continue;
    const atom = `${MP4_FREEFORM_PREFIX}${item.name}`;
    const group = groups.get(atom) ?? { values: [], typed: false };
    if (item.type === 1) group.values.push(decodeText(item.value));
    else group.typed = true;
    groups.set(atom, group);
  }
  for (const [atom, edit] of log) {
    if (!atom.startsWith(MP4_FREEFORM_PREFIX)) continue;
    if (edit.values.length === 0) {
      groups.delete(atom);
      continue;
    }
    groups.set(
      atom,
      edit.type === 1
        ? { values: edit.values.map(decodeText), typed: false }
        : { values: [], typed: true },
    );
  }
  const out: Contribution[] = [];
  for (const [atom, group] of groups) {
    if (group.typed) continue;
    const property = atomPropertyKey(atom);
    if (property === undefined) continue;
    const wireKey = asciiUpper(property);
    const field = fromTagLibKey(wireKey);
    if (!affected.has(field)) continue;
    out.push({ atom, wireKey, field, values: group.values });
  }
  return out;
}

/** The fields a pending edit can change a property slot for. */
function affectedFields(log: AtomEditLog): Set<string> {
  const affected = new Set<string>();
  for (const [atom, edit] of log) {
    if (atom === "trkn") affected.add("totalTracks");
    if (atom === "disk") affected.add("totalDiscs");
    if (atom === "rtng") affected.add("itunesAdvisory");
    const property = atomPropertyKey(atom);
    if (property !== undefined) {
      affected.add(fromTagLibKey(asciiUpper(property)));
    }
  }
  return affected;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function winner(
  field: string,
  contributions: readonly Contribution[],
): Contribution | undefined {
  const canonicalWire = toTagLibKey(field);
  const canonical = contributions.filter((c) => c.wireKey === canonicalWire);
  if (canonical.length > 0) {
    // TagLib's item map is sorted by atom name; the last one wins the slot.
    const sorted = [...canonical].sort((a, b) => compare(a.atom, b.atom));
    return sorted[sorted.length - 1];
  }
  if (contributions.length === 0) return undefined;
  // TagLib's PropertyMap sorts its keys; the last alias spelling wins.
  const sorted = [...contributions].sort((a, b) =>
    compare(a.wireKey, b.wireKey),
  );
  return sorted[sorted.length - 1];
}

/** The property map as if every pending atom edit had been applied. */
export function overlayPropertySurface(
  tagData: Record<string, unknown> | null,
  log: AtomEditLog,
): Record<string, unknown> {
  const next = { ...tagData };
  if (log.size === 0) return next;
  const affected = affectedFields(log);
  const contributions = new Map<string, Contribution[]>();
  for (const contribution of [
    ...standardContributions(tagData, log, affected),
    ...freeformContributions(tagData, log, affected),
  ]) {
    const list = contributions.get(contribution.field);
    if (list === undefined)
      contributions.set(contribution.field, [contribution]);
    else list.push(contribution);
  }
  for (const field of affected) {
    const best = winner(field, contributions.get(field) ?? []);
    const mirror = mirrorForRawKey(field);
    if (best === undefined) {
      delete next[field];
      if (mirror !== undefined) delete next[mirror.numeric];
      continue;
    }
    if (mirror !== undefined) stageRawWrite(next, mirror, best.values);
    else next[field] = [...best.values];
  }
  return next;
}
