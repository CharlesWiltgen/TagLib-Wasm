/**
 * MP4 item operations for BaseAudioFileImpl (taglib-saq6 split): standard
 * atoms through the property surface, freeform atoms through the item API.
 */

import { isWriteBack } from "../utils/same-value.ts";
import type { WasmFileHandle } from "../wasm.ts";
import type { FileType, MP4FreeformItem } from "../types.ts";
import {
  fromRawFreeformItem,
  MP4_ITEM_VALUE_LIMIT,
  parseFreeformAtomKey,
  toRawFreeformItem,
  validateFreeformItems,
} from "../utils/mp4-freeform.ts";
import { MetadataError, UnsupportedFormatError } from "../errors.ts";
import { assertStorableString } from "./string-input.ts";

/** Throw unless the format is MP4/M4A. */
function assertMp4(handle: WasmFileHandle, format: FileType): void {
  if (!handle.isMP4()) {
    throw new UnsupportedFormatError(format, ["MP4", "M4A"]);
  }
}

/** MP4 atoms whose item is not a string; the string item API cannot express them. */
export const REJECTED_MP4_ITEM_ATOMS: ReadonlySet<string> = new Set([
  "covr",
  "stem",
  "chpl",
]);

/**
 * Throw unless `key` may cross the string item API. `covr` and `stem` carry
 * CoverArt/Stem items and `chpl` a chapter table; a string write would destroy
 * the atom's shape. No log entry can name them (ADR-010 decision 1).
 */
export function assertItemKey(key: string, operation: "read" | "write"): void {
  if (REJECTED_MP4_ITEM_ATOMS.has(key)) {
    throw new MetadataError(
      operation,
      `"${key}" is a complex MP4 atom: use the picture or chapter API`,
    );
  }
  if (key === "gnre") {
    throw new MetadataError(
      operation,
      `"gnre" is the legacy numeric genre atom and cannot round-trip through the exact-item API: use getProperty("genre") or setProperty("genre", ...) instead`,
      key,
    );
  }
}

/** `rtng` is the advisory byte: an integer 0-255, or empty to remove it. */
function assertAdvisoryValue(value: string): void {
  if (value !== "" && (!/^\d+$/.test(value) || Number(value) > 255)) {
    throw new MetadataError(
      "write",
      `"rtng" must be an integer 0-255 or empty: got "${value}"`,
    );
  }
}

const emptyToUndefined = (value: string): string | undefined =>
  value === "" ? undefined : value;

export function getMP4ItemFromHandle(
  handle: WasmFileHandle,
  format: FileType,
  key: string,
): string | undefined {
  assertMp4(handle, format);
  assertItemKey(key, "read");
  // One read grammar above both bindings: malformed freeform keys and bare
  // non-4CC keys read as undefined rather than letting a backend's item map
  // decide, and a `----:` atom with a colon-bearing name is never addressed.
  if (!isReadableItemKey(key)) return undefined;
  return emptyToUndefined(handle.getMP4Item(key));
}

function isReadableItemKey(key: string): boolean {
  if (key.includes("\0")) return false;
  if (key.startsWith("----")) return parseFreeformAtomKey(key) !== undefined;
  return isMp4FourCC(key);
}

export function setMP4ItemOnHandle(
  handle: WasmFileHandle,
  format: FileType,
  key: string,
  value: string,
): void {
  assertMp4(handle, format);
  assertItemKey(key, "write");
  assertStorableString(key, "MP4 atom key");
  assertStorableString(value, "MP4 item value");
  if (new TextEncoder().encode(value).byteLength > MP4_ITEM_VALUE_LIMIT) {
    throw new MetadataError("write", "MP4 item values are limited to 1 MiB");
  }
  if (isWriteBack(value, () => getMP4ItemFromHandle(handle, format, key)))
    return;
  if (key === "rtng") {
    // rtng is the native advisory byte: validate its range, then use the same
    // exact-atom write as every other item.
    assertAdvisoryValue(value);
    if (value === "") handle.removeMP4Item(key);
    else handle.setMP4Item(key, value);
    return;
  }
  assertItemKeyForm(key);
  // Every atom goes to the item API. The C++ primitive picks the item
  // TagLib's own factory builds for a mapped 4CC and stores it under the
  // caller's exact key, so a standard atom no longer edits its whole field
  // (ADR-010 decision 3). An empty value is the documented clear.
  if (value === "") {
    handle.removeMP4Item(key);
    return;
  }
  handle.setMP4Item(key, value);
}

export function removeMP4ItemFromHandle(
  handle: WasmFileHandle,
  format: FileType,
  key: string,
): void {
  assertMp4(handle, format);
  assertItemKey(key, "write");
  assertStorableString(key, "MP4 atom key");
  if (key === "rtng") {
    handle.removeMP4Item(key);
    return;
  }
  assertItemKeyForm(key);
  handle.removeMP4Item(key);
}

export function getMP4FreeformItemsFromHandle(
  handle: WasmFileHandle,
  format: FileType,
): MP4FreeformItem[] {
  assertMp4(handle, format);
  if (!handle.getMP4FreeformItems) {
    throw new MetadataError(
      "read",
      "MP4 freeform items are unavailable on this backend",
    );
  }
  return handle.getMP4FreeformItems().map(fromRawFreeformItem);
}

export function setMP4FreeformItemsOnHandle(
  handle: WasmFileHandle,
  format: FileType,
  items: readonly MP4FreeformItem[],
): void {
  assertMp4(handle, format);
  if (!handle.setMP4FreeformItems) {
    throw new MetadataError(
      "write",
      "MP4 freeform items are unavailable on this backend",
    );
  }
  validateFreeformItems(items);
  const rawItems = items.map(toRawFreeformItem);
  for (const item of rawItems) {
    if (item.value.byteLength > MP4_ITEM_VALUE_LIMIT) {
      throw new MetadataError("write", "MP4 item values are limited to 1 MiB");
    }
  }
  handle.setMP4FreeformItems(rawItems);
}

/**
 * Reject a key that is neither a valid 4CC nor a well-formed
 * `----:mean:name` freeform key (the typed freeform-list grammar).
 */
function assertItemKeyForm(key: string): void {
  if (key.includes("\0")) {
    throw new MetadataError(
      "write",
      `MP4 atom names cannot contain embedded NUL bytes: ${JSON.stringify(key)}`,
    );
  }
  if (key.startsWith("----")) {
    if (parseFreeformAtomKey(key) === undefined) {
      throw new MetadataError(
        "write",
        `"${key}" is not a valid ----:mean:name MP4 freeform key`,
      );
    }
    return;
  }
  if (!isMp4FourCC(key)) {
    throw new MetadataError(
      "write",
      `"${key}" is not an MP4 4CC atom name or a ----:mean:name freeform key`,
    );
  }
}

/**
 * True for an MP4 4CC atom name: four code units, each one Latin-1 byte. A
 * non-Latin-1 name would be truncated by TagLib's Latin-1 atom conversion.
 */
function isMp4FourCC(key: string): boolean {
  if (key.length !== 4) return false;
  for (let i = 0; i < key.length; i++) {
    if (key.charCodeAt(i) > 0xff) return false;
  }
  return true;
}
