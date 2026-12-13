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
import { applyPairOverlay } from "../../utils/pair-intent.ts";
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
  const entryValue =
    entry === undefined ? undefined : String(entry.value ?? "");
  if (entryValue !== undefined && entryValue !== "") return entryValue;
  // A pair atom's `_mp4Items` entry is an existence marker: the exact value
  // lives in the item's property projection (twin-aware existence decides).
  if (key === "trkn" || key === "disk") {
    if (!hasMP4Item(state, key)) return "";
    return props.getProperty(
      state.tagData,
      key === "trkn" ? "TRACKNUMBER" : "DISCNUMBER",
    );
  }
  return entryValue ?? "";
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
      overlayPropertySurface(state.tagData, state.atomEdits),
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
      overlayPropertySurface(state.tagData, state.atomEdits),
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
  return props.getBasicTagData(applyPairOverlay(base ?? {}, state.pairIntent));
}

export function getLyrics(state: AtomEditState): RawLyrics[] {
  return state.atomEdits.size === 0
    ? channelLyrics(state.tagData)
    : overlayLyrics(state.tagData, state.atomEdits);
}
