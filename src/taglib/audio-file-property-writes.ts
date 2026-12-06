/**
 * Text-property writes for BaseAudioFileImpl (taglib-saq6 split): alias
 * normalization, int-pair totals, lyrics preservation and MP4 atom names.
 */

import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import type { PropertyMap } from "../types.ts";
import {
  fromTagLibKey,
  mp4FreeformAtomNames,
  toTagLibKey,
} from "../constants/properties.ts";
import { MP4_ITEM_NAMES_KEY } from "./mp4-item-names.ts";

const LYRICS_WIRE_KEY = toTagLibKey("lyrics"); // "LYRICS"

export function setPropertiesOnHandle(
  handle: WasmFileHandle,
  module: TagLibModule,
  properties: PropertyMap,
): void {
  const translated: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(properties)) {
    if (values !== undefined) {
      // Alias wire keys ("ALBUM ARTIST", "TOTALTRACKS", ...) normalize to the
      // canonical wire key on write, matching the read-side resolution
      // (taglib-7ru2): fromTagLibKey maps alias -> camel, toTagLibKey maps
      // camel -> canonical wire. Canonical keys round-trip unchanged.
      const wireKey = toTagLibKey(fromTagLibKey(key));
      // An empty total is the documented clear, not a value. WASI's merge
      // model deletes the key on [], while Emscripten's replace model only
      // removes it when the key is ABSENT — an empty list survives as an empty
      // TXXX/freeform item and reads back as [""] (taglib-w53y). Omitting it
      // also keeps the int-pair fold from turning TRACKNUMBER "3" + TRACKTOTAL
      // [""] into "3/" on Emscripten.
      const emptyTotal =
        (wireKey === "TRACKTOTAL" || wireKey === "DISCTOTAL") &&
        values.every((v) => v === "");
      if (emptyTotal && !module.isWasi) continue;
      translated[wireKey] = emptyTotal ? [] : values;
    }
  }
  pairTotalsWithExistingNumbers(handle, translated);
  preserveLyricsSlot(handle, translated);
  appendMp4AtomNames(translated);
  handle.setProperties(translated);
}

/**
 * A total-only write pairs with the number the file already has: without the
 * numerator, the int-pair fold keeps the old denominator under WASI's merge
 * model and Emscripten's replace model writes "0/<total>". A pair in the same
 * map still wins (the w53y read-modify-write rule).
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
 * Lyrics is owned by get/setLyrics(), not the properties() surface; when a
 * text-only setProperties (e.g. the applyTags read-modify-write) omits it,
 * preserve the existing frame so the replace-style Emscripten setProperties
 * can't drop it. WASI keeps lyrics in tagData, so its handle never returns this
 * key and the branch is a no-op there (taglib-eyp).
 */
function preserveLyricsSlot(
  handle: WasmFileHandle,
  translated: Record<string, string[]>,
): void {
  if (LYRICS_WIRE_KEY in translated) return;
  const existing = handle.getProperties()[LYRICS_WIRE_KEY];
  if (existing !== undefined) translated[LYRICS_WIRE_KEY] = existing;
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
  module: TagLibModule,
  key: string,
  value: string,
): void {
  // Alias wire keys normalize to canonical, matching setProperties (taglib-7ru2).
  const wireKey = toTagLibKey(fromTagLibKey(key));
  if ((wireKey === "TRACKTOTAL" || wireKey === "DISCTOTAL") && value === "") {
    clearTotal(handle, module, wireKey);
    return;
  }
  if (wireKey === "TRACKTOTAL" || wireKey === "DISCTOTAL") {
    // An explicit total replaces a denominator the pair value already states;
    // the int-pair fold would otherwise keep the pair's own denominator and
    // silently ignore the write.
    const rawKey = wireKey === "TRACKTOTAL" ? "TRACKNUMBER" : "DISCNUMBER";
    const current = handle.getProperty(rawKey);
    const slash = current.indexOf("/");
    if (slash !== -1) {
      handle.setProperty(rawKey, current.slice(0, slash));
    }
  }
  const nextValue = preserveIntPairTotal(handle, wireKey, value);
  // Same atom-name channel setProperties uses: without it, a property backed
  // by a mixed-case MP4 freeform atom is written under TagLib's upper-cased
  // name on BOTH backends (taglib-bnhl). setProperty has no property-map to
  // carry the reserved key, so it goes through the dedicated handle call.
  const atomNames = mp4FreeformAtomNames([wireKey]);
  if (atomNames.length > 0 && handle.isMP4()) {
    writeMp4FreeformProperty(handle, module, wireKey, value, atomNames);
    return;
  }
  handle.setProperty(wireKey, nextValue);
}

/**
 * An empty total is a clear, not an "n/" value. Route it through the map so
 * the int-pair fold never sees a one-element [""] list (Emscripten appended
 * the empty string and produced "3/"; WASI dropped it).
 */
function clearTotal(
  handle: WasmFileHandle,
  module: TagLibModule,
  wireKey: string,
): void {
  const rest = { ...handle.getProperties() };
  if (module.isWasi) rest[wireKey] = [];
  else delete rest[wireKey];
  handle.setProperties(rest);
}

/**
 * A bare number write on an int-pair field keeps an existing total, matching
 * tag().setTrack() and applyTags({track}) (taglib-eq3). A raw "n/total" and an
 * empty clear still win. Emscripten folds the total eagerly, so without this,
 * setting the total before the number lost it where WASI's save-time fold kept
 * it.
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
 * immediately by the Embind proxy. What the propmap itself carries then
 * differs per backend:
 *  - WASI (merge model): [wireKey]: [] — the merge DELETES the key from
 *    tagData (absent keys are untouched), so the wire no longer carries the
 *    value that would re-create the atom.
 *  - Embind (replace model): the key must be ABSENT from the map — an
 *    empty-list entry would re-create the item in setProperties' write pass
 *    after the directive removed it.
 */
function writeMp4FreeformProperty(
  handle: WasmFileHandle,
  module: TagLibModule,
  wireKey: string,
  value: string,
  atomNames: readonly string[],
): void {
  if (value === "") {
    const prior = handle.getMp4ItemRemovals?.() ?? [];
    handle.setMp4ItemRemovals?.([...new Set([...prior, ...atomNames])]);
    if (module.isWasi) {
      handle.setProperties({
        ...handle.getProperties(),
        [wireKey]: [],
      });
    } else {
      const rest = { ...handle.getProperties() };
      delete rest[wireKey];
      handle.setProperties(rest);
    }
    return;
  }
  handle.setProperties({
    ...handle.getProperties(),
    [wireKey]: [value],
    [MP4_ITEM_NAMES_KEY]: [...atomNames],
  });
}
