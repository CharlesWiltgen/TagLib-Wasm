/**
 * The property surface over the WASI tag-data snapshot.
 *
 * Pure functions over tagData: the WasiFileHandle wrappers add destruction
 * guards. Extracted from file-handle.ts in the taglib-1dfc split.
 */

import {
  canonicalPropertyKey,
  fromTagLibKey,
} from "../../constants/properties.ts";
import { stringifyScalar } from "../../utils/mirror-fields.ts";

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
