/**
 * Shared string-input policy for the public write boundary.
 *
 * WASI encodes JS strings with TextEncoder (unpaired surrogates become U+FFFD)
 * while Embind's generated UTF-8 writer emits invalid UTF-8 that TagLib's
 * checked conversion clears — so an ill-formed UTF-16 string must be rejected
 * once, before either binding sees a mutation.
 */

import type { BasicTagData } from "../types/tags.ts";
import { MetadataError } from "../errors.ts";

/** True when `value` contains an unpaired UTF-16 surrogate code unit. */
export function hasUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Reject a string that cannot cross the UTF-8 boundary losslessly. */
export function assertWellFormedString(value: string, label: string): void {
  if (hasUnpairedSurrogate(value)) {
    throw new MetadataError(
      "write",
      `Invalid ${label}: contains an unpaired UTF-16 surrogate`,
    );
  }
}

/** Validate every basic-tag scalar before any of them is written. */
export function assertWellFormedBasicTagStrings(
  data: Partial<BasicTagData>,
): void {
  for (const field of [
    "title",
    "artist",
    "album",
    "comment",
    "genre",
  ] as const) {
    const value = data[field];
    if (typeof value === "string") {
      assertWellFormedString(value, `tag ${field}`);
    }
  }
}
