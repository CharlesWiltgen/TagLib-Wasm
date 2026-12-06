/**
 * MP4 item operations over the WASI tag-data snapshot (taglib-saq6 split).
 *
 * Core item CRUD lives here; the write directives are in mp4-item-directives
 * and the typed freeform channel in mp4-freeform. Both are re-exported so the
 * WASI handle keeps importing this module as `mp4`.
 *
 * Pure functions over tagData: the WasiFileHandle wrappers add destruction
 * guards. Extracted from file-handle.ts in the taglib-1dfc split.
 */

import { fromTagLibKey, mp4AtomWireKey } from "../../constants/properties.ts";
import type { RawMP4ItemEntry } from "./tag-keys.ts";
import { mirrorForRawKey, stringifyScalar } from "../../utils/mirror-fields.ts";
import { getProperty, setProperties, setProperty } from "./property-surface.ts";
import {
  registerMp4ItemName,
  registerMp4ItemRemoval,
} from "./mp4-item-directives.ts";
import { upsertFreeformAtom, withoutFreeformAtom } from "./mp4-freeform.ts";

type ItemMap = Record<string, RawMP4ItemEntry>;

/**
 * Normalize an MP4 item key for the PropertyMap path. TagLib's MP4 PropertyMap
 * keys a freeform `----:mean:NAME` atom by its bare NAME, uppercased (the usual
 * key remap then maps known atoms like iTunNORM -> appleSoundCheck). WASI MP4
 * items ride the PropertyMap, so the full iTunes atom key that Emscripten's
 * dedicated Item API uses must be normalized or the value is silently dropped
 * on save (taglib-1qn). Non-freeform keys pass through unchanged.
 */
export function mp4ItemPropertyKey(key: string): string {
  if (key.startsWith("----:")) {
    return key.slice(key.lastIndexOf(":") + 1).toUpperCase();
  }
  // A STANDARD atom ("trkn", "©nam") is not a PropertyMap key either — TagLib
  // keys it by the corresponding property. Without this, WASI looked up
  // tagData["trkn"] while the value lives under `trackNumber`, so every item
  // operation on a standard atom silently targeted nothing (taglib-0piv).
  return mp4AtomWireKey(key) ?? key;
}

/** Read an MP4 item; foreign-mean atoms ride their full `----:` slot. */
export function getMP4Item(
  tagData: Record<string, unknown> | null,
  key: string,
): string {
  // A foreign-mean freeform atom never reaches the PropertyMap; the shim
  // ships it in the snapshot under its FULL atom name instead, and setMP4Item
  // keeps that slot current for staged writes (taglib-5ibr). Checked first:
  // the bare-name property slot can name a DIFFERENT atom (TagLib files
  // "MYTAG" under Apple's namespace).
  if (key.startsWith("----:")) {
    const foreign: unknown = tagData?.[key];
    if (foreign !== undefined) {
      if (Array.isArray(foreign)) {
        const first: unknown = foreign[0];
        return stringifyScalar(first);
      }
      return stringifyScalar(foreign);
    }
  }
  const items = tagData?._mp4Items as ItemMap | undefined;
  const entry = items?.[key];
  if (entry !== undefined) {
    return stringifyScalar(typeof entry === "string" ? entry : entry.value);
  }
  return getProperty(tagData, mp4ItemPropertyKey(key));
}

/** rtng is owned by the advisory bridge; keep the ITUNESADVISORY slot in step. */
function setAdvisoryItem(
  tagData: Record<string, unknown> | null,
  value: string,
): Record<string, unknown> {
  const next = setProperties(tagData, {
    ITUNESADVISORY: value === "" ? [] : [value],
  });
  const items = (next._mp4Items as ItemMap | undefined) ?? {};
  const updated = { ...items };
  if (value === "") delete updated.rtng;
  else updated.rtng = { value };
  return { ...next, _mp4Items: updated };
}

/**
 * An exact 4CC with no PropertyMap mapping: TagLib's setProperties would file
 * it as an Apple freeform twin under the uppercased name, so carry an
 * exact-name directive for the save (taglib-5y0s). The read map keeps a staged
 * value readable before the file is reopened.
 */
function setExactNameItem(
  tagData: Record<string, unknown> | null,
  key: string,
  value: string,
): Record<string, unknown> {
  const items = (tagData?._mp4Items as ItemMap | undefined) ?? {};
  const values =
    (tagData?._mp4ItemValues as Record<string, string> | undefined) ?? {};
  const existing = items[key];
  const entry: RawMP4ItemEntry = existing?.property
    ? { value, property: existing.property }
    : { value };
  let next: Record<string, unknown> = {
    ...tagData,
    _mp4Items: { ...items, [key]: entry },
    _mp4ItemValues: { ...values, [key]: value },
  };
  // Keep the PropertyMap slot TagLib maps this atom to in step: the item
  // engine applies before apply_propmap, so a stale snapshot value would
  // otherwise win (the same rule the freeform channel documents).
  if (existing?.property !== undefined) {
    next[fromTagLibKey(existing.property)] = [value];
  }
  const removals = next._mp4ItemRemovals as string[] | undefined;
  if (removals?.includes(key)) {
    next = {
      ...next,
      _mp4ItemRemovals: removals.filter((name) => name !== key),
    };
  }
  return next;
}

/** PropertyMap-backed item write, mirroring a freeform atom's typed view. */
function setMappedItem(
  tagData: Record<string, unknown> | null,
  key: string,
  value: string,
): Record<string, unknown> {
  let next = setProperty(tagData, mp4ItemPropertyKey(key), value);
  if (!key.startsWith("----:")) return next;
  // The property slot above is keyed by the UPPERCASED bare name, which is
  // what TagLib's PropertyMap will hand back. Register the caller's exact
  // spelling so the C++ write path can restore it (taglib-bnhl).
  next = registerMp4ItemName(next, key);
  // A snapshot from a file that already held this atom serves reads under the
  // full name; without this a staged overwrite would read back stale
  // (taglib-5ibr). The key never reaches the propMap — the C++ decoder drops
  // `----:` keys.
  if (next[key] !== undefined) {
    next = { ...next, [key]: value };
  }
  return upsertFreeformAtom(next, key, value);
}

/** Write an MP4 item; returns the next snapshot record. */
export function setMP4Item(
  tagData: Record<string, unknown> | null,
  key: string,
  value: string,
): Record<string, unknown> {
  if (key === "rtng") return setAdvisoryItem(tagData, value);
  if (!key.startsWith("----:") && mp4AtomWireKey(key) === undefined) {
    return setExactNameItem(tagData, key, value);
  }
  return setMappedItem(tagData, key, value);
}

/** rtng removal through the advisory bridge. */
function removeAdvisoryItem(
  tagData: Record<string, unknown>,
): Record<string, unknown> {
  let cleared = setProperties(tagData, { ITUNESADVISORY: [] });
  const items = cleared._mp4Items as ItemMap | undefined;
  if (items !== undefined) {
    const updated = { ...items };
    delete updated.rtng;
    cleared = { ...cleared, _mp4Items: updated };
  }
  return cleared;
}

/**
 * Exact-name raw atom: drop the staged read/write slots and register the
 * on-disk removal; setProperty cannot express it (taglib-5y0s).
 */
function removeExactNameItem(
  tagData: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const currentItems = tagData._mp4Items as ItemMap | undefined;
  const property = currentItems?.[key]?.property;
  const drop = (map: Record<string, unknown> | undefined) =>
    map === undefined
      ? undefined
      : Object.fromEntries(Object.entries(map).filter(([k]) => k !== key));
  const items = drop(currentItems);
  const values = drop(
    tagData._mp4ItemValues as Record<string, string> | undefined,
  );
  const next: Record<string, unknown> = { ...tagData };
  if (items !== undefined) next._mp4Items = items;
  if (values !== undefined) next._mp4ItemValues = values;
  // The removal happens before apply_propmap, so the mapped property must
  // not carry the old value back (taglib-5y0s review).
  if (property !== undefined) {
    const camel = fromTagLibKey(property);
    delete next[camel];
    const mirror = mirrorForRawKey(camel);
    if (mirror !== undefined) delete next[mirror.numeric];
  }
  return registerMp4ItemRemoval(next, key);
}

/**
 * Foreign-mean freeform atom: the value may sit under the raw `----:` key
 * (snapshot mirror, taglib-5ibr) — delete it there AND record the exact atom
 * name for the C++ save to removeItem() (the PropertyMap erase pass cannot
 * express foreign atoms, taglib-65nm).
 */
function removeFreeformItem(
  next: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  delete next[key];
  return registerMp4ItemRemoval(withoutFreeformAtom(next, key), key);
}

/** Remove an MP4 item; returns the next snapshot record (null on no-op). */
export function removeMP4Item(
  tagData: Record<string, unknown> | null,
  key: string,
): Record<string, unknown> | null {
  if (!tagData) return null;
  if (key === "rtng") return removeAdvisoryItem(tagData);
  if (!key.startsWith("----:") && mp4AtomWireKey(key) === undefined) {
    return removeExactNameItem(tagData, key);
  }
  let next = tagData;
  if (key.startsWith("----:")) next = removeFreeformItem(next, key);
  // "trkn" now resolves to TRACKNUMBER, so the numeric mirror IS reachable
  // here and must go with the raw value — otherwise tag().track keeps
  // reporting a removed track (taglib-qpl mirror invariant).
  const mappedKey = fromTagLibKey(mp4ItemPropertyKey(key));
  delete next[mappedKey];
  const mirror = mirrorForRawKey(mappedKey);
  if (mirror !== undefined) delete next[mirror.numeric];
  return next;
}

// Keep the WASI handle's `mp4.*` namespace intact after the file split.
export * from "./mp4-item-directives.ts";
export * from "./mp4-freeform.ts";
