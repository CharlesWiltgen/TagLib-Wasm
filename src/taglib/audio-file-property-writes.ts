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

export function setPropertiesOnHandle(
  handle: WasmFileHandle,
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
      // An empty total is the documented clear, not a value: [] removes the
      // key on both backends, where [""] would survive as an empty TXXX or
      // freeform item and fold TRACKNUMBER "3" into "3/" (taglib-w53y).
      const emptyTotal =
        (wireKey === "TRACKTOTAL" || wireKey === "DISCTOTAL") &&
        values.every((v) => v === "");
      translated[wireKey] = emptyTotal ? [] : values;
    }
  }
  appendMp4AtomNames(translated);
  handle.setProperties(translated);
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
  // Alias wire keys normalize to canonical, matching setProperties (taglib-7ru2).
  const wireKey = toTagLibKey(fromTagLibKey(key));
  // The int-pair numerator/denominator fold is the native boundary's job
  // (format-aware: only MPEG/MP4 store the pair in one field). Synthesizing a
  // TRACKNUMBER delta here was unconditional and corrupted APEv2 aliases and
  // ID3v1 comment preservation on total-only writes.
  const nextValue = preserveIntPairTotal(handle, wireKey, value);
  // The clearing contract: an empty value removes the property. Written as a
  // value, Emscripten keeps an empty item ([""] on MP4/ASF/Matroska, an empty
  // bare COMM that the save-time ID3v1 sync then turns into setComment(""),
  // which deletes every described COMM frame). On MP4 this is the same native
  // property-delta path as setProperties, so a typed freeform twin survives.
  if (nextValue === "") {
    handle.setProperties({ [wireKey]: [] });
    return;
  }
  // Same atom-name channel setProperties uses: without it, a property backed
  // by a mixed-case MP4 freeform atom is written under TagLib's upper-cased
  // name on BOTH backends (taglib-bnhl).
  const atomNames = mp4FreeformAtomNames([wireKey]);
  if (atomNames.length > 0 && handle.isMP4()) {
    handle.setProperties({
      [wireKey]: [nextValue],
      [MP4_ITEM_NAMES_KEY]: [...atomNames],
    });
    return;
  }
  handle.setProperty(wireKey, nextValue);
}

/**
 * A bare number write on an int-pair field keeps an existing total, matching
 * tag().setTrack() and applyTags({track}) (taglib-eq3). A raw "n/total" and an
 * empty clear still win. On MP4 the native owner reads the live trkn/disk
 * denominator itself (single-property write kind), so a freeform TRACKNUMBER
 * twin can never supply it.
 */
function preserveIntPairTotal(
  handle: WasmFileHandle,
  wireKey: string,
  value: string,
): string {
  if (
    (wireKey !== "TRACKNUMBER" && wireKey !== "DISCNUMBER") ||
    value === "" ||
    value.includes("/") ||
    handle.isMP4()
  ) {
    return value;
  }
  const existing = handle.getProperty(wireKey);
  const slash = existing.indexOf("/");
  return slash === -1 ? value : `${value}${existing.slice(slash)}`;
}
