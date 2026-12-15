/**
 * The property surface over the WASI tag-data snapshot.
 *
 * Pure functions over tagData: the WasiFileHandle wrappers add destruction
 * guards. Extracted from file-handle.ts in the taglib-1dfc split.
 */

import type { BasicTagData } from "../../types/tags.ts";
import {
  canonicalPropertyKey,
  fromTagLibKey,
} from "../../constants/properties.ts";
import { basicTagStrings } from "../../utils/basic-tag.ts";
import { stringifyScalar } from "../../utils/mirror-fields.ts";

/** The readable basic-tag surface: the live TagLib scalar map alone. */
export function getBasicTagData(
  tagData: Record<string, unknown> | null,
): BasicTagData {
  const live = tagData?._tag;
  const tag =
    live !== null && typeof live === "object"
      ? (live as Record<string, unknown>)
      : {};
  return {
    ...basicTagStrings((field) => tag[field]),
    year: Number(tag.year ?? 0) || 0,
    track: Number(tag.track ?? 0) || 0,
  };
}

/** Single-property read (first value of arrays). */
export function getProperty(
  tagData: Record<string, unknown> | null,
  key: string,
): string {
  const mappedKey = fromTagLibKey(canonicalPropertyKey(key));
  if (tagData === null || !Object.hasOwn(tagData, mappedKey)) return "";
  const stored: unknown = tagData[mappedKey];
  if (Array.isArray(stored)) {
    const first: unknown = stored[0];
    return stringifyScalar(first);
  }
  return stringifyScalar(stored);
}
