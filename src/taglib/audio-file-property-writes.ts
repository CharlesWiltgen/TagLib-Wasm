/**
 * Text-property writes for BaseAudioFileImpl (taglib-saq6 split): alias
 * normalization and MP4 atom names.
 *
 * Numeric pair components are no longer composed here (plan §A1): they cross
 * as components. `normalizeTagInput` preserves a typed numerator under the
 * synthetic `track` key, so the handle can tell it from the raw
 * `TRACKNUMBER` spelling; every other key normalizes to its canonical wire key.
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
import { isPairComponentKey } from "../utils/pair-intent.ts";

/** The synthetic key that carries a TYPED numerator (not a raw pairing). */
export const TYPED_TRACK_KEY = "track";

export function setPropertiesOnHandle(
  handle: WasmFileHandle,
  properties: PropertyMap,
): void {
  rejectControlKeys(Object.keys(properties));
  const translated: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(properties)) {
    if (values === undefined) continue;
    if (key === TYPED_TRACK_KEY) {
      // Keep the typed provenance for one-shot TagInput.track / applyTags.
      translated[TYPED_TRACK_KEY] = values;
      continue;
    }
    // A WIRE-spelled pair component (TRACKTOTAL / TOTALTRACKS / TRACKNUM ...)
    // keeps its supplied spelling so the reducer can rank a canonical key
    // above an alias regardless of insertion order (review Important A3/F1).
    // Camel keys normalize like every other property; the synthetic typed
    // keys `track` / `disc` keep their provenance marker. Lists are verbatim:
    // [] is a clear, [""] is a literal value (plan §A2a).
    if (isPairComponentKey(key)) {
      const synthetic = key === TYPED_TRACK_KEY || key === "disc";
      const wireSpelling = /^[A-Z0-9_]+$/.test(key);
      translated[
        synthetic || wireSpelling ? key : toTagLibKey(fromTagLibKey(key))
      ] = values;
      continue;
    }
    // Alias wire keys ("ALBUM ARTIST", ...) normalize to the canonical wire
    // key on write, matching the read-side resolution (taglib-7ru2).
    translated[toTagLibKey(fromTagLibKey(key))] = values;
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
  rejectControlKeys([key]);
  // Alias wire keys normalize to canonical, matching setProperties (taglib-7ru2).
  const wireKey = toTagLibKey(fromTagLibKey(key));
  // An empty value removes the property (the clearing contract). A literal
  // empty string is only expressible through a one-shot TagInput or an
  // explicit [""] list, never through setProperty.
  if (value === "") {
    handle.setProperties({ [wireKey]: [] });
    return;
  }
  // Mixed-case MP4 freeform atoms need their exact name on the same call.
  const atomNames = mp4FreeformAtomNames([wireKey]);
  if (handle.isMP4() && atomNames.length > 0) {
    handle.setProperties({
      [wireKey]: [value],
      [MP4_ITEM_NAMES_KEY]: [...atomNames],
    });
    return;
  }
  handle.setProperty(wireKey, value);
}
