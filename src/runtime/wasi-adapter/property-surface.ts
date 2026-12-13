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
  readNumericMirror,
  stringifyScalar,
  TRACK_MIRROR,
} from "../../utils/mirror-fields.ts";
import { AUDIO_KEYS, INTERNAL_KEYS } from "./tag-keys.ts";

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
