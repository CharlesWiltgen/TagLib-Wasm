/**
 * The property surface over the WASI tag-data snapshot.
 *
 * Pure functions over tagData: the WasiFileHandle wrappers add destruction
 * guards. Extracted from file-handle.ts in the taglib-1dfc split.
 */

import type { BasicTagData } from "../../types/tags.ts";
import { fromTagLibKey, toTagLibKey } from "../../constants/properties.ts";
import { basicTagStrings } from "../../utils/basic-tag.ts";
import {
  DATE_MIRROR,
  isShadowedNumericMirror,
  mirrorForRawKey,
  readNumericMirror,
  stageNumericWrite,
  stageRawWrite,
  stringifyScalar,
  TRACK_MIRROR,
} from "../../utils/mirror-fields.ts";
import { isControlKey } from "../../utils/control-keys.ts";
import { AUDIO_KEYS, INTERNAL_KEYS, type RawMP4ItemEntry } from "./tag-keys.ts";

/** The readable basic-tag surface (first-value idiom, numeric mirrors). */
export function getBasicTagData(
  tagData: Record<string, unknown> | null,
): BasicTagData {
  const d = tagData ?? {};
  return {
    ...basicTagStrings((field) => d[field]),
    year: readNumericMirror(d, DATE_MIRROR),
    track: readNumericMirror(d, TRACK_MIRROR),
  };
}

/**
 * Merge a basic-tag write into the snapshot. setYear()/setTrack() are
 * authoritative for their wire key: the raw mirror is replaced so a stale
 * "1975-10-31" or "3/12" cannot shadow the new number, and a non-positive
 * value clears the field outright (taglib-bk7, taglib-qpl).
 */
export function setBasicTagData(
  tagData: Record<string, unknown> | null,
  data: Partial<BasicTagData>,
): Record<string, unknown> {
  const merged = { ...tagData, ...data } as Record<string, unknown>;
  if (data.year !== undefined) {
    stageNumericWrite(merged, DATE_MIRROR, data.year);
  }
  if (data.track !== undefined) {
    stageNumericWrite(merged, TRACK_MIRROR, data.track);
  }
  return merged;
}

/**
 * Convert a snapshot value to property strings. Undefined means the value is
 * not representable: objects (including arrays of none) and empty arrays are
 * absent. An empty array is the cleared-state marker (itunesAdvisory's rtng
 * removal signal, taglib-an30); the surface shows cleared fields as absent,
 * matching Emscripten.
 */
function propertyValues(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.length === 0 ? undefined : value.map(String);
  }
  if (typeof value === "object") return undefined;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    typeof value === "symbol"
  ) {
    return [String(value)];
  }
  return undefined;
}

/** The property map over the snapshot, excluding audio/internal keys. */
export function getProperties(
  tagData: Record<string, unknown> | null,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const data = tagData ?? {};

  for (const [key, value] of Object.entries(data)) {
    if (AUDIO_KEYS.has(key) || INTERNAL_KEYS.has(key)) continue;
    // A reserved write-time directive staged in the snapshot (`_delta`) is
    // never a readable property; `_FOO` (uppercase) is user metadata.
    if (isControlKey(key)) continue;
    // The foreign-atom read channel (taglib-5ibr): full `----:mean:name`
    // keys are getMP4Item's, not properties — TagLib's PropertyMap never
    // carries a foreign mean, so Emscripten's properties() has no such key.
    if (key.startsWith("----:")) continue;
    // `year` is a numeric mirror of the DATE property; when the full `date`
    // string is present it carries DATE, so skip `year` to avoid both mapping
    // to the same "DATE" wire key (taglib-bk7).
    // A numeric mirror and its raw partner share one wire key, so emitting
    // both would collide; the raw string carries more information and wins.
    if (isShadowedNumericMirror(data, key)) continue;
    if (value === undefined || value === null) continue;
    if (value === 0 || value === "") continue;

    const values = propertyValues(value);
    if (values === undefined) continue;
    result[toTagLibKey(key)] = values;
  }

  return result;
}

/**
 * Keep the exact-name MP4 item read map in step with a property write (the
 * item engine applies before the PropertyMap, and getMP4Item() reads this map;
 * taglib-5y0s review). One atom per property key in practice; loop for safety.
 */
export function syncRawItemSlots(
  next: Record<string, unknown>,
  wireKey: string,
  value: string | undefined,
): void {
  const items = next._mp4Items as Record<string, RawMP4ItemEntry> | undefined;
  if (items === undefined) return;
  const matches = Object.keys(items).filter(
    (name) => items[name]?.property === wireKey,
  );
  if (matches.length === 0) return;
  const updated = { ...items };
  for (const name of matches) {
    if (value === undefined) delete updated[name];
    else updated[name] = { ...items[name], value };
  }
  next._mp4Items = updated;
  // A later property write is authoritative; a surviving item directive would
  // let the C++ seed resurrect an atom the property write just cleared.
  const directives = next._mp4ItemValues as Record<string, string> | undefined;
  if (directives !== undefined) {
    const updatedDirectives = { ...directives };
    for (const name of matches) delete updatedDirectives[name];
    next._mp4ItemValues = updatedDirectives;
  }
}

/**
 * The visible values of one pair component, as `getProperties()` would show
 * them. The shared numeric-pair reducer reads this to inherit a denominator the
 * file already states; both adapters feed it their own read surface, which is
 * the same merged projection.
 */
export function readPropertyValues(
  tagData: Record<string, unknown> | null,
  field: string,
): readonly string[] {
  return propertyValues(tagData?.[field]) ?? [];
}

/**
 * Stage the numeric-pair reducer's accumulated components into the live
 * snapshot, so a handle's staged read is the same record the save will send.
 * The reducer owns the pair; this function only projects it onto the snapshot
 * shape (raw array + derived mirror for a number, a plain field for a total).
 */
export function stageNumericPairIntent(
  tagData: Record<string, unknown> | null,
  pairDelta: ReadonlyMap<string, readonly string[] | null>,
): Record<string, unknown> {
  const next = { ...tagData } as Record<string, unknown>;
  for (const [field, values] of pairDelta) {
    const mirror = mirrorForRawKey(field);
    if (mirror !== undefined) {
      // `[]` clears the raw value and its mirror; stageRawWrite keeps any
      // sibling total, which the reducer's own entry stages next.
      stageRawWrite(next, mirror, values ?? []);
      continue;
    }
    if (values === null) delete next[field];
    else next[field] = [...values];
  }
  return next;
}

/** Merge-style property write ([] removes); returns the next snapshot record. */
export function setProperties(
  tagData: Record<string, unknown> | null,
  props: Record<string, string[]>,
): Record<string, unknown> {
  const next = { ...tagData } as Record<string, unknown>;
  for (const [key, values] of Object.entries(props)) {
    const camelKey = fromTagLibKey(key);
    if (camelKey === "_mp4ItemNames") {
      // Accumulate: a setMP4Item earlier in this handle's life may already
      // have registered a name that this call does not mention.
      const existing = (next._mp4ItemNames as string[] | undefined) ?? [];
      next._mp4ItemNames = [...new Set([...existing, ...values])];
      continue;
    }
    const mirror = mirrorForRawKey(camelKey);
    if (mirror !== undefined) {
      // Raw string verbatim, mirror re-derived; an empty list clears both.
      stageRawWrite(next, mirror, values);
    } else if (values.length === 0) {
      // An empty value list clears the property (TagLib PropertyMap
      // semantics). This is what lets clearTags() actually remove a field
      // under the merge model both backends share (taglib-nc5).
      // EXCEPT itunesAdvisory: MP4's rtng item is invisible to TagLib's
      // property map, so the C++ layer must SEE the empty list to remove
      // it (taglib-an30) — an absent key would leave the stale rtng atom
      // behind on MP4. The wire carries [] and apply_mp4_advisory removes
      // the item; getProperties() hides empty arrays from the surface.
      if (camelKey === "itunesAdvisory") next[camelKey] = [];
      else delete next[camelKey];
    } else {
      next[camelKey] = values;
    }
    syncRawItemSlots(
      next,
      toTagLibKey(camelKey),
      values.length === 0 ? undefined : values[0],
    );
  }
  return next;
}

/** Single-property read (first value of arrays). */
export function getProperty(
  tagData: Record<string, unknown> | null,
  key: string,
): string {
  const mappedKey = fromTagLibKey(key);
  const stored: unknown = tagData?.[mappedKey];
  if (Array.isArray(stored)) {
    const first: unknown = stored[0];
    return stringifyScalar(first);
  }
  return stringifyScalar(stored);
}

/** Single-property write; returns the next snapshot record. */
export function setProperty(
  tagData: Record<string, unknown> | null,
  key: string,
  value: string,
): Record<string, unknown> {
  const mappedKey = fromTagLibKey(key);
  const mirror = mirrorForRawKey(mappedKey);
  const next = { ...tagData } as Record<string, unknown>;
  if (mirror !== undefined) {
    // The mirror must never outlive the raw string: an empty value is a clear,
    // and an unparseable one has no valid mirror. Leaving a stale number made
    // a delete a silent no-op and let tag() contradict the file (taglib-qpl,
    // taglib-iyfr).
    stageRawWrite(next, mirror, value === "" ? [] : [value]);
  } else {
    next[mappedKey] = value;
  }
  syncRawItemSlots(next, toTagLibKey(key), value === "" ? undefined : value);
  return next;
}
