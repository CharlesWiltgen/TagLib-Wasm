/**
 * WASI MP4 item/list write operations over the atom-edit log (ADR-010
 * decisions 4/5/9). The log is one entry per atom, last write wins; the file
 * is changed by C++ replaying it immediately before the save. Reads and the
 * property-write hook live in the sibling modules re-exported below.
 *
 * Pure over the handle state: `file-handle.ts` adds the destruction guards.
 */

import type { RawLyrics } from "../../wasm.ts";
import type { RawMP4FreeformItem } from "../../types/tags.ts";
import type {
  EditedFieldValues,
  MP4AtomEditWire,
} from "../../types/mp4-atom-edits.ts";
import { splitFreeformAtom } from "../../taglib/mp4-atom-fields.ts";
import { withAtomEdit, type AtomEditLog } from "../../taglib/mp4-atom-edits.ts";
import { setLyrics as stageLyrics } from "./structured-fields.ts";
import * as props from "./property-surface.ts";
import {
  RATING_ATOM,
  cloneFreeformItems,
  effectiveFreeform,
  encodeText,
  getRatings,
  rawFreeformItems,
  setRatings,
  syncRatingsFromAtom,
  type AtomEditState,
} from "./mp4-effective-state.ts";
import { applyPropertyWrite } from "./mp4-property-writes.ts";

export * from "./mp4-edit-reads.ts";
export { getRatings, setRatings };
export { applyBasicWrite } from "./mp4-property-writes.ts";

/**
 * Drop `_mp4ItemNames` entries for atoms that are no longer live (G1): a name
 * must be honoured by the C++ restore only while its atom exists, or a later
 * canonical write keeps the old spelling.
 */
function pruneItemNames(state: AtomEditState): void {
  const names = state.tagData?._mp4ItemNames;
  if (!Array.isArray(names)) return;
  const live = new Set(
    effectiveFreeform(state).map((item) => `----:${item.mean}:${item.name}`),
  );
  const kept = (names as string[]).filter((name) => live.has(name));
  const tagData = { ...state.tagData };
  if (kept.length > 0) tagData._mp4ItemNames = kept;
  else delete tagData._mp4ItemNames;
  state.tagData = tagData;
}

/** Record one item edit; `value === ""` removes the atom (handle contract). */
export function setMP4Item(
  state: AtomEditState,
  key: string,
  value: string,
): void {
  if (key === "rtng") {
    writeAdvisory(state, value);
    return;
  }
  const values = value === "" ? [] : [encodeText(value)];
  state.atomEdits = withAtomEdit(state.atomEdits, { key, type: 1, values });
  if (key === RATING_ATOM) {
    syncRatingsFromAtom(
      state,
      value === ""
        ? []
        : [
            {
              mean: "com.apple.iTunes",
              name: "RATING",
              type: 1,
              value: values[0],
            },
          ],
    );
  }
}

export function removeMP4Item(state: AtomEditState, key: string): void {
  if (key === "rtng") {
    writeAdvisory(state, "");
    return;
  }
  state.atomEdits = withAtomEdit(state.atomEdits, {
    key,
    type: 1,
    values: [],
  });
  if (key === RATING_ATOM) syncRatingsFromAtom(state, []);
  pruneItemNames(state);
}

/** `rtng` is the advisory byte: a property write through the same hook. */
function writeAdvisory(state: AtomEditState, value: string): void {
  const values = value === "" ? [] : [value];
  applyPropertyWrite(
    state,
    { kind: "propertyMap", entries: { ITUNESADVISORY: values } },
    (base) => props.setProperties(base, { ITUNESADVISORY: values }),
  );
}

function sameGroup(
  a: readonly RawMP4FreeformItem[],
  b: readonly RawMP4FreeformItem[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    if (item.type !== other.type || item.value.length !== other.value.length) {
      return false;
    }
    return item.value.every((byte, i) => byte === other.value[i]);
  });
}

function groupByAtom(
  items: readonly RawMP4FreeformItem[],
): Map<string, RawMP4FreeformItem[]> {
  const groups = new Map<string, RawMP4FreeformItem[]>();
  for (const item of items) {
    const atom = `----:${item.mean}:${item.name}`;
    const group = groups.get(atom) ?? [];
    group.push(item);
    groups.set(atom, group);
  }
  return groups;
}

/** Diff the effective list against the new one; record only changed atoms. */
export function setFreeformItems(
  state: AtomEditState,
  items: readonly RawMP4FreeformItem[],
): void {
  const before = groupByAtom(effectiveFreeform(state));
  const after = groupByAtom(items);
  let log = state.atomEdits;
  for (const atom of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(atom) ?? [];
    const next = after.get(atom) ?? [];
    if (sameGroup(previous, next)) continue;
    const parts = splitFreeformAtom(atom);
    if (parts === undefined) continue;
    const type = next[0]?.type ?? previous[0]?.type ?? 1;
    log = withAtomEdit(log, {
      key: atom,
      type,
      values: next.map((item) => new Uint8Array(item.value)),
    });
    if (atom === RATING_ATOM) syncRatingsFromAtom(state, next);
  }
  state.atomEdits = log;
  pruneItemNames(state);
}

/** The un-overlaid read state: `_mp4Freeform` as read (rebuild copying). */
export function getRawFreeformItems(
  state: AtomEditState,
): RawMP4FreeformItem[] {
  return cloneFreeformItems(rawFreeformItems(state.tagData));
}

export function setRawFreeformItems(
  state: AtomEditState,
  items: readonly RawMP4FreeformItem[],
): void {
  state.tagData = {
    ...state.tagData,
    _mp4Freeform: cloneFreeformItems(items),
  };
}

export function getMp4AtomEdits(state: AtomEditState): MP4AtomEditWire[] {
  return [...state.atomEdits.values()].map((edit) => [
    edit.key,
    edit.type,
    edit.values.map((value) => new Uint8Array(value)),
  ]);
}

export function setMp4AtomEdits(
  state: AtomEditState,
  edits: readonly MP4AtomEditWire[],
): void {
  let log: AtomEditLog = new Map();
  for (const [key, type, values] of edits) {
    log = withAtomEdit(log, { key, type, values });
  }
  state.atomEdits = log;
}

/** The written property value per field (null = cleared), for rebuilds. */
export function getEditedFields(state: AtomEditState): EditedFieldValues {
  return Object.fromEntries(
    [...state.writtenFields].map(([field, values]) => [
      field,
      values === null ? null : [...values],
    ]),
  );
}

/** A `setProperties` write through the property-write hook. */
export function applyProperties(
  state: AtomEditState,
  properties: Record<string, string[]>,
): void {
  applyPropertyWrite(
    state,
    { kind: "propertyMap", entries: properties },
    (base) => props.setProperties(base, properties),
  );
}

export function applyProperty(
  state: AtomEditState,
  key: string,
  value: string,
): void {
  const values = value === "" ? [] : [value];
  applyPropertyWrite(
    state,
    { kind: "propertyMap", entries: { [key]: values } },
    (base) => props.setProperty(base, key, value),
  );
}

/** `setLyrics` is a property write to the LYRICS (`©lyr`) atom. */
export function applyLyrics(state: AtomEditState, lyrics: RawLyrics[]): void {
  const texts = lyrics.map((lyric) => lyric.text).filter((text) => text !== "");
  applyPropertyWrite(
    state,
    { kind: "propertyMap", entries: { LYRICS: texts } },
    (base) => stageLyrics(base, lyrics),
  );
}
