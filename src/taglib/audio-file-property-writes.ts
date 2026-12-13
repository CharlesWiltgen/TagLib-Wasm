/**
 * Text-property writes for BaseAudioFileImpl (taglib-saq6 split): alias
 * normalization, int-pair totals and MP4 atom names.
 */

import type { WasmFileHandle } from "../wasm.ts";
import type { PropertyMap } from "../types.ts";
import {
  fromTagLibKey,
  mp4FreeformAtomNames,
  toTagLibKey,
} from "../constants/properties.ts";
import { MP4_ITEM_NAMES_KEY } from "./mp4-item-names.ts";
import { rejectControlKeys } from "../utils/control-keys.ts";

export function setPropertiesOnHandle(
  handle: WasmFileHandle,
  properties: PropertyMap,
): void {
  rejectControlKeys(Object.keys(properties));
  const translated: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(properties)) {
    if (values !== undefined) {
      // Alias wire keys ("ALBUM ARTIST", "TOTALTRACKS", ...) normalize to the
      // canonical wire key on write, matching the read-side resolution
      // (taglib-7ru2): fromTagLibKey maps alias -> camel, toTagLibKey maps
      // camel -> canonical wire. Canonical keys round-trip unchanged.
      const wireKey = toTagLibKey(fromTagLibKey(key));
      // An empty total is the documented clear, not a value: [] removes the
      // key on both backends, where [""] would survive as an empty TXXX or
      // freeform item and fold TRACKNUMBER "3" into "3/" (taglib-w53y).
      const emptyTotal =
        (wireKey === "TRACKTOTAL" || wireKey === "DISCTOTAL") &&
        values.every((v) => v === "");
      translated[wireKey] = emptyTotal ? [] : values;
    }
  }
  // MP4 stores the pair in ONE atom and its exact-atom log folds a raw trkn
  // edit into the written fields at save; pair a total-only write with the
  // atom's own numerator here so that fold cannot keep the stale denominator.
  // MPEG and the other unions stay a total-only intent for the native pair
  // planner, which pairs each owning tag's OWN numerator (review #2).
  if (handle.isMP4()) pairTotalsWithExistingNumbers(handle, translated);
  appendMp4AtomNames(translated);
  handle.setProperties(translated);
}

/**
 * A total-only MP4 write pairs with the atom's materialized numerator: the
 * exact-atom log folds a pending trkn/disk edit into the written fields, and a
 * pair that already states a denominator would otherwise drop the new total.
 */
function pairTotalsWithExistingNumbers(
  handle: WasmFileHandle,
  translated: Record<string, string[]>,
): void {
  for (const [totalKey, rawKey] of [
    ["TRACKTOTAL", "TRACKNUMBER"],
    ["DISCTOTAL", "DISCNUMBER"],
  ] as const) {
    const totals = translated[totalKey];
    if (totals === undefined || totals.every((v) => v === "")) continue;
    if (translated[rawKey] !== undefined) continue;
    const numerator = handle.getProperty(rawKey).split("/")[0];
    if (numerator !== "") translated[rawKey] = [numerator];
  }
}

/**
 * Properties backed by a mixed-case MP4 freeform atom lose their casing in
 * TagLib's PropertyMap. C++ repairs it, but for an atom not yet on disk it
 * needs the name, and the PROPERTIES table is where we keep it (taglib-bnhl).
 */
function appendMp4AtomNames(translated: Record<string, string[]>): void {
  const atomNames = mp4FreeformAtomNames(Object.keys(translated));
  if (atomNames.length > 0) translated[MP4_ITEM_NAMES_KEY] = atomNames;
}

export function setPropertyOnHandle(
  handle: WasmFileHandle,
  key: string,
  value: string,
): void {
  rejectControlKeys([key]);
  // Alias wire keys normalize to canonical, matching setProperties (taglib-7ru2).
  const wireKey = toTagLibKey(fromTagLibKey(key));
  if ((wireKey === "TRACKTOTAL" || wireKey === "DISCTOTAL") && value === "") {
    clearTotal(handle, wireKey);
    return;
  }
  // On MP4 the pair is ONE atom and the resolved map is the only owner, so the
  // later-write-wins rule needs the current numerator rewritten bare before the
  // total; the atom planner then folds `<number>/<new total>`. On the union
  // formats an explicit total is a TOTAL-ONLY intent instead: the native
  // planner replaces the denominator on each owning tag that states a number,
  // preserving that tag's own numerator. Copying the merged read's numerator
  // into every owner is what destroyed APEv2's and ID3v1's own numbers
  // (review #2).
  if (handle.isMP4() && (wireKey === "TRACKTOTAL" || wireKey === "DISCTOTAL")) {
    const rawKey = wireKey === "TRACKTOTAL" ? "TRACKNUMBER" : "DISCNUMBER";
    const current = handle.getProperty(rawKey);
    const slash = current.indexOf("/");
    if (slash !== -1) handle.setProperty(rawKey, current.slice(0, slash));
  }
  // Non-MP4 pair intent is resolved by the shared reducer at the adapter's
  // write boundary (which also inherits the on-disk denominator), so composing
  // it here from the backend's live read is what made WASI and Embind diverge.
  const nextValue = handle.isMP4()
    ? preserveIntPairTotal(handle, wireKey, value)
    : value;
  // Same atom-name channel setProperties uses: without it, a property backed
  // by a mixed-case MP4 freeform atom is written under TagLib's upper-cased
  // name on BOTH backends (taglib-bnhl). setProperty has no property-map to
  // carry the reserved key, so it goes through the dedicated handle call.
  const atomNames = mp4FreeformAtomNames([wireKey]);
  if (atomNames.length > 0 && handle.isMP4()) {
    writeMp4FreeformProperty(handle, wireKey, value, atomNames);
    return;
  }
  // The clearing contract: an empty value removes the property. Written as a
  // value, Emscripten keeps an empty item ([""] on MP4/ASF/Matroska, an empty
  // bare COMM that the save-time ID3v1 sync then turns into setComment(""),
  // which deletes every described COMM frame).
  if (nextValue === "") {
    handle.setProperties({ [wireKey]: [] });
    return;
  }
  handle.setProperty(wireKey, nextValue);
}

/**
 * An empty total is a clear, not an "n/" value. Route it through the map so
 * the int-pair fold never sees a one-element [""] list (Emscripten appended
 * the empty string and produced "3/"; WASI dropped it).
 */
function clearTotal(handle: WasmFileHandle, wireKey: string): void {
  handle.setProperties({ [wireKey]: [] });
}

/**
 * A bare number write on an int-pair field keeps an existing total, matching
 * tag().setTrack() and applyTags({track}) (taglib-eq3). A raw "n/total" and an
 * empty clear still win. This is MP4-only: its pair is one atom whose
 * exact-atom log is materialized eagerly on BOTH backends, so the second write
 * must see the pair the first one left. Non-MP4 intent is resolved by the
 * shared reducer at the adapter boundary (src/utils/numeric-pair-intent.ts).
 */
function preserveIntPairTotal(
  handle: WasmFileHandle,
  wireKey: string,
  value: string,
): string {
  if (
    (wireKey !== "TRACKNUMBER" && wireKey !== "DISCNUMBER") ||
    value === "" ||
    value.includes("/")
  ) {
    return value;
  }
  const existing = handle.getProperty(wireKey);
  const slash = existing.indexOf("/");
  return slash === -1 ? value : `${value}${existing.slice(slash)}`;
}

/**
 * Write a property backed by an exact-case MP4 freeform atom.
 *
 * Clearing contract (taglib-qyw2): an empty value must REMOVE the item. The
 * PropertyMap erase pass computes freeform item names from the property table
 * (upper-cased "ITUNNORM") and misses the restored exact-case atom on disk
 * (taglib-bnhl), so the exact name is queued through the deletion directive
 * (taglib-65nm) — consumed by the WASI shim before apply_propmap, applied
 * immediately by the Embind proxy. The propmap then carries [wireKey]: [],
 * which both backends' merge removes, so nothing re-creates the atom.
 */
function writeMp4FreeformProperty(
  handle: WasmFileHandle,
  wireKey: string,
  value: string,
  atomNames: readonly string[],
): void {
  if (value === "") {
    const prior = handle.getMp4ItemRemovals?.() ?? [];
    handle.setMp4ItemRemovals?.([...new Set([...prior, ...atomNames])]);
    handle.setProperties({ [wireKey]: [] });
    return;
  }
  handle.setProperties({
    [wireKey]: [value],
    [MP4_ITEM_NAMES_KEY]: [...atomNames],
  });
}
