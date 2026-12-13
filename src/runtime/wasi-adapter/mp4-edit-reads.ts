/**
 * The WASI MP4 read surface over the atom-edit log (ADR-010 decision 8): the
 * file as if every call so far had been applied. Exact-atom existence decides
 * standard reads; pending values render through TagLib's item handlers; the
 * freeform list is effective; lyrics overlay a pending `©lyr` edit.
 */

import type { RawLyrics } from "../../wasm.ts";
import type { BasicTagData, RawMP4FreeformItem } from "../../types/tags.ts";
import type { RawMP4ItemEntry } from "./tag-keys.ts";
import { fromTagLibKey } from "../../constants/properties.ts";
import {
  MP4_ATOM_PROPERTY,
  splitFreeformAtom,
} from "../../taglib/mp4-atom-fields.ts";
import {
  getLyrics as overlayLyrics,
  overlayBasicTagData,
  overlayPropertySurface,
} from "../../taglib/mp4-atom-edits.ts";
import { renderItemValue } from "../../taglib/mp4-item-render.ts";
import { standardAtomExists } from "../../taglib/mp4-atom-snapshot.ts";
import { RATING_ATOM } from "../../taglib/mp4-atom-writes.ts";
import {
  PAIR_FAMILIES,
  applyPairOverlay,
  pairFamilyTouched,
} from "../../utils/pair-intent.ts";
import { PAIR_SPECS } from "../../utils/pair-intent-types.ts";
import * as props from "./property-surface.ts";
import { getLyrics as channelLyrics } from "./structured-fields.ts";
import {
  cloneFreeformItems,
  decodeText,
  effectiveFreeform,
  type AtomEditState,
} from "./mp4-effective-state.ts";

function itemMap(state: AtomEditState): Record<string, RawMP4ItemEntry> {
  const items = state.tagData?._mp4Items;
  return typeof items === "object" && items !== null
    ? (items as Record<string, RawMP4ItemEntry>)
    : {};
}

/**
 * The staged MP4 property projection starts from the ORIGINAL atom set with
 * pending exact replacements/removals applied (the retained baseline), never
 * from the resolved pair edit already in the log (plan §B2). The component
 * slots then overlay on top.
 */
function projectMp4PairBaseline<T extends Record<string, unknown>>(
  state: AtomEditState,
  props: T,
): T {
  const next: Record<string, unknown> = { ...props };
  for (const family of PAIR_FAMILIES) {
    if (!pairFamilyTouched(state.pairIntent[family])) continue;
    // The WASI snapshot's property surface is camelCase ("trackNumber"); a
    // wire-spelled key here deletes nothing and leaves the resolved edit's
    // manufactured numerator visible (review Important).
    const key = PAIR_SPECS[family].rawField;
    delete next[key];
    const baseline = state.mp4Baseline.get(family);
    if (baseline === undefined || baseline === null) continue;
    const slash = baseline.indexOf("/");
    const numberText = slash === -1 ? baseline : baseline.slice(0, slash);
    const totalText = slash === -1 ? "" : baseline.slice(slash + 1);
    const total = Number.parseInt(totalText, 10);
    next[key] = [total ? `${numberText}/${totalText}` : numberText];
  }
  // The projection is shape-preserving: only the pair keys are rewritten.
  return next as T;
}

function exactFreeformItem(
  state: AtomEditState,
  key: string,
): RawMP4FreeformItem | undefined {
  const parts = splitFreeformAtom(key);
  if (parts === undefined) return undefined;
  return effectiveFreeform(state).find(
    (item) => item.mean === parts.mean && item.name === parts.name,
  );
}

/** `getMP4Item`: pending edit first, then the exact atom, never a field. */
export function getMP4Item(state: AtomEditState, key: string): string {
  const edit = state.atomEdits.get(key);
  if (edit !== undefined) {
    return edit.values.length === 0 ? "" : renderItemValue(key, edit);
  }
  if (key.startsWith("----:")) {
    const item = exactFreeformItem(state, key);
    return item?.type === 1 ? decodeText(item.value) : "";
  }
  const entry = itemMap(state)[key];
  // The snapshot carries the exact value for every raw item, pairs included
  // (IntPair renders "n/t"). No pair read may fall back to the property
  // projection: that surface is the staged overlay, not the atom (plan §B1).
  return entry === undefined ? "" : String(entry.value ?? "");
}

/** Exact-atom existence (the facade's standard-atom read gate). */
export function hasMP4Item(state: AtomEditState, key: string): boolean {
  const edit = state.atomEdits.get(key);
  if (edit !== undefined) return edit.values.length > 0;
  if (key.startsWith("----:")) {
    return exactFreeformItem(state, key) !== undefined;
  }
  if (itemMap(state)[key] !== undefined) return true;
  const property = MP4_ATOM_PROPERTY.get(key);
  return (
    property !== undefined &&
    standardAtomExists(
      state.tagData,
      state.atomEdits,
      key,
      property,
      fromTagLibKey(property),
    )
  );
}

/** The effective freeform list (pending edits included, typed atoms too). */
export function getFreeformItems(state: AtomEditState): RawMP4FreeformItem[] {
  return cloneFreeformItems(effectiveFreeform(state));
}

/** The staged RATING atom while the ratings channel is the dirty one. */
function stagedRating(state: AtomEditState): string | undefined {
  if (state.atomEdits.has(RATING_ATOM)) return undefined;
  const item = effectiveFreeform(state).find(
    (entry) => entry.mean === "com.apple.iTunes" && entry.name === "RATING",
  );
  return item?.type === 1 ? decodeText(item.value) : undefined;
}

export function getProperties(state: AtomEditState): Record<string, string[]> {
  const result = props.getProperties(
    applyPairOverlay(
      projectMp4PairBaseline(
        state,
        overlayPropertySurface(state.tagData, state.atomEdits),
      ),
      state.pairIntent,
    ),
  );
  const rating = stagedRating(state);
  // The dirty ratings channel is applied after the property map at save, so
  // it is authoritative for the RATING surface.
  if (rating !== undefined) result.RATING = [rating];
  return result;
}

export function getProperty(state: AtomEditState, key: string): string {
  if (fromTagLibKey(key) === "RATING") {
    const rating = stagedRating(state);
    // Only the staged channel short-circuits; a pending RATING edit is a
    // regular overlay contribution below.
    if (rating !== undefined) return rating;
  }
  if (fromTagLibKey(key) === "lyrics") {
    const lyrics = overlayLyrics(state.tagData, state.atomEdits);
    if (lyrics.length > 0) return lyrics[0].text;
  }
  return props.getProperty(
    applyPairOverlay(
      projectMp4PairBaseline(
        state,
        overlayPropertySurface(state.tagData, state.atomEdits),
      ),
      state.pairIntent,
    ),
    key,
  );
}

export function getTagData(state: AtomEditState): BasicTagData {
  // With no pending edit the snapshot is already the live state; the overlay
  // exists to apply the log. The component slots then project the staged
  // numerator/total (plan §B2), including the typed `track` narrowing.
  const base =
    state.atomEdits.size === 0
      ? state.tagData
      : overlayBasicTagData(state.tagData, state.atomEdits);
  // The atom overlay refreshes the projection for MP4; every other staged
  // scalar write is captured intent, overlaid last (never a re-derived read).
  return props.getBasicTagData(
    applyPairOverlay(base ?? {}, state.pairIntent),
    state.writtenFields,
  );
}

export function getLyrics(state: AtomEditState): RawLyrics[] {
  return state.atomEdits.size === 0
    ? channelLyrics(state.tagData)
    : overlayLyrics(state.tagData, state.atomEdits);
}
