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
import {
  atomDerivedField,
  atomFields,
  atomsForField,
  MP4_FREEFORM_PREFIX,
  splitFreeformAtom,
} from "../../taglib/mp4-atom-fields.ts";
import {
  groupByAtom,
  RATING_ATOM,
  sameGroup,
} from "../../taglib/mp4-atom-writes.ts";
import { snapshotStandardItems } from "../../taglib/mp4-atom-snapshot.ts";
import { fromTagLibKey, toTagLibKey } from "../../constants/properties.ts";
import { mirrorForRawKey } from "../../utils/mirror-fields.ts";
import { withAtomEdit, type AtomEditLog } from "../../taglib/mp4-atom-edits.ts";
import { setLyrics as stageLyrics } from "./structured-fields.ts";
import * as props from "./property-surface.ts";
import {
  effectiveFreeform,
  encodeText,
  pruneItemNames,
  syncRatingsFromAtom,
  type AtomEditState,
} from "./mp4-effective-state.ts";
import {
  applyExactMp4Pair,
  applyPropertyWrite,
  commitMp4PairUpdate,
  computeMp4PairUpdate,
  withoutPairEntries,
} from "./mp4-property-writes.ts";
import {
  isPairComponentKey,
  pairUpdateFromEntries,
} from "../../utils/pair-intent.ts";

export * from "./mp4-edit-reads.ts";
export { getRatings, setRatings } from "./mp4-effective-state.ts";
export { applyBasicWrite } from "./mp4-property-writes.ts";

/** Delete a field's property slot unless another live atom still owns it. */
function releaseOwnedFields(state: AtomEditState, atom: string): void {
  if (!atom.startsWith(MP4_FREEFORM_PREFIX)) return;
  const fields = atomFields(atom, 1);
  if (fields.length === 0) return;
  const live = effectiveFreeform(state);
  const next = { ...state.tagData };
  for (const field of fields) {
    const stillOwned = live.some((item) => {
      const name = `----:${item.mean}:${item.name}`;
      // A twin feeds the same property key (W4).
      if (item.type === 1 && atomDerivedField(name) === field) return true;
      return atomFields(name, item.type).includes(field);
    });
    if (stillOwned) continue;
    // A standard atom the field still produces (a pending edit, or an atom on
    // the file) must not be erased (W1: aART beside a freeform alias).
    const standardAlive = atomsForField(field).some((atom) => {
      if (atom.startsWith("----:")) return false;
      const edit = state.atomEdits.get(atom);
      if (edit !== undefined) return edit.values.length > 0;
      return snapshotStandardItems(state.tagData)[atom] !== undefined;
    });
    if (standardAlive) continue;
    // The replace-style property save would otherwise rewrite the atom the
    // removal just deleted (B2): drop the value so TagLib erases the field.
    const key = fromTagLibKey(toTagLibKey(field));
    delete next[key];
    const mirror = mirrorForRawKey(key);
    if (mirror !== undefined) delete next[mirror.numeric];
  }
  state.tagData = next;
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
  if (key === "trkn" || key === "disk") {
    const exact = applyExactMp4Pair(
      state.pairIntent,
      state.mp4Baseline,
      state.atomEdits,
      key === "trkn" ? "track" : "disc",
      value === "" ? null : value,
    );
    state.pairIntent = exact.pairIntent;
    state.atomEdits = exact.log;
    return;
  }
  const values = value === "" ? [] : [encodeText(value)];
  state.atomEdits = withAtomEdit(state.atomEdits, { key, type: 1, values });
  pruneItemNames(state);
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
  if (key === "trkn" || key === "disk") {
    const exact = applyExactMp4Pair(
      state.pairIntent,
      state.mp4Baseline,
      state.atomEdits,
      key === "trkn" ? "track" : "disc",
      null,
    );
    state.pairIntent = exact.pairIntent;
    state.atomEdits = exact.log;
    return;
  }
  state.atomEdits = withAtomEdit(state.atomEdits, {
    key,
    type: 1,
    values: [],
  });
  releaseOwnedFields(state, key);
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
  for (const atom of before.keys()) {
    if (!after.has(atom)) releaseOwnedFields(state, atom);
  }
  pruneItemNames(state);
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
  // Validate the whole candidate (pair multiplicity/grammar included) BEFORE
  // any field or atom-log entry commits (plan §A4; review Critical A4).
  const staged = computeMp4PairUpdate(state, pairUpdateFromEntries(properties));
  const rest = withoutPairEntries(properties);
  if (Object.keys(rest).length > 0) {
    applyPropertyWrite(state, { kind: "propertyMap", entries: rest }, (base) =>
      props.setProperties(base, rest),
    );
  }
  commitMp4PairUpdate(state, staged);
}

export function applyProperty(
  state: AtomEditState,
  key: string,
  value: string,
): void {
  const values = value === "" ? [] : [value];
  const staged = computeMp4PairUpdate(
    state,
    pairUpdateFromEntries({ [key]: values }),
  );
  if (!isPairComponentKey(key)) {
    applyPropertyWrite(
      state,
      { kind: "propertyMap", entries: { [key]: values } },
      (base) => props.setProperty(base, key, value),
    );
  }
  commitMp4PairUpdate(state, staged);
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
