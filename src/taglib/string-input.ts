/**
 * Shared string-input policy for the public write boundary.
 *
 * WASI encodes JS strings with TextEncoder (unpaired surrogates become U+FFFD)
 * while Embind's generated UTF-8 writer emits invalid UTF-8 that TagLib's
 * checked conversion clears — so an ill-formed UTF-16 string must be rejected
 * once, before either binding sees a mutation.
 *
 * An embedded NUL is rejected here too: TagLib ends or splits text at it in
 * every format, and a picture, SYLT or POPM string holding one shifts the data
 * stored behind it. No TagLib read returns one, so a read always writes back.
 */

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

/**
 * Reject a string that no tag can store as given. `nulRemedy` says what to
 * write instead of an embedded NUL, where there is such a form.
 */
export function assertStorableString(
  value: string,
  label: string,
  nulRemedy?: string,
): void {
  if (hasUnpairedSurrogate(value)) {
    throw new MetadataError(
      "write",
      `Invalid ${label}: contains an unpaired UTF-16 surrogate`,
    );
  }
  if (value.includes("\0")) {
    throw new MetadataError(
      "write",
      `Invalid ${label}: contains an embedded NUL, which no tag can store${nulRemedy === undefined ? "" : `; ${nulRemedy}`}`,
    );
  }
}
