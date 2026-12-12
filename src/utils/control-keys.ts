/**
 * Write-time control keys versus legitimate user metadata.
 *
 * The native control-key convention (src/capi/taglib_write.cpp `should_skip`)
 * reserves `_` followed by a LOWERCASE letter: `_mp4ChapterStyle`, `_stripId3`,
 * `_mp4ItemNames`, `_delta`, ... Those are directives, never properties. A
 * user property with an uppercase second character (`_FOO`, the APE/TXXX
 * shape) is ordinary metadata and must round-trip (taglib-984r review).
 *
 * One predicate for the whole TypeScript boundary: classify at the public
 * edge, reject a directive write explicitly, and filter directives out of the
 * readable property map.
 */

import { MetadataError } from "../errors.ts";

/** True for a reserved `_`+lowercase write-time directive key. */
export function isControlKey(key: string): boolean {
  if (key.length < 2 || key[0] !== "_") return false;
  return key[1] >= "a" && key[1] <= "z";
}

/** Throw for any reserved key in a public property write. */
export function rejectControlKeys(keys: readonly string[]): void {
  for (const key of keys) {
    if (!isControlKey(key)) continue;
    throw new MetadataError(
      "write",
      `Cannot write reserved control key "${key}": it is a write-time directive, not a property`,
    );
  }
}
