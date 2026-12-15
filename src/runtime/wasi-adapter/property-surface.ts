/**
 * The property surface over the WASI tag-data snapshot.
 *
 * Pure functions over tagData: the WasiFileHandle wrappers add destruction
 * guards. Extracted from file-handle.ts in the taglib-1dfc split.
 */

import type { BasicTagData } from "../../types/tags.ts";
import { fromTagLibKey } from "../../constants/properties.ts";
import { basicTagStrings } from "../../utils/basic-tag.ts";
import {
  DATE_MIRROR,
  readNumericMirror,
  stringifyScalar,
  TRACK_MIRROR,
} from "../../utils/mirror-fields.ts";

/** The readable basic-tag surface: live TagLib scalar map, with snapshot fallback. */
export function getBasicTagData(
  tagData: Record<string, unknown> | null,
): BasicTagData {
  const d = tagData ?? {};
  const live = d._tag;
  if (live !== null && typeof live === "object") {
    const tag = live as Record<string, unknown>;
    return {
      ...basicTagStrings((field) => tag[field]),
      year: Number(tag.year ?? 0) || 0,
      track: Number(tag.track ?? 0) || 0,
    };
  }
  // Snapshots without the native tag scalar map (older builds and test
  // doubles) project from the property map instead.
  return {
    ...basicTagStrings((field) => d[field]),
    year: readNumericMirror(d, DATE_MIRROR),
    track: readNumericMirror(d, TRACK_MIRROR),
  };
}

/** Single-property read (first value of arrays). */
export function getProperty(
  tagData: Record<string, unknown> | null,
  key: string,
): string {
  const mappedKey = fromTagLibKey(key);
  if (tagData === null || !Object.hasOwn(tagData, mappedKey)) return "";
  const stored: unknown = tagData[mappedKey];
  if (Array.isArray(stored)) {
    const first: unknown = stored[0];
    return stringifyScalar(first);
  }
  return stringifyScalar(stored);
}
