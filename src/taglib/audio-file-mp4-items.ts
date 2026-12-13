/**
 * MP4 item operations for BaseAudioFileImpl (taglib-saq6 split): standard
 * atoms through the property surface, freeform atoms through the item API.
 */

import type { WasmFileHandle } from "../wasm.ts";
import type { FileType, MP4FreeformItem } from "../types.ts";
import {
  fromRawFreeformItem,
  toRawFreeformItem,
  validateFreeformItems,
} from "../utils/mp4-freeform.ts";
import { MP4_ATOM_PROPERTY } from "./mp4-atom-fields.ts";
import { MetadataError, UnsupportedFormatError } from "../errors.ts";

/** MP4 pair text: one or two decimal integers, each 0..32767. */
function isValidMp4PairValue(value: string): boolean {
  const parts = value.split("/");
  const valid = (text: string): boolean =>
    /^[0-9]+$/.test(text) && Number.parseInt(text, 10) <= 32767;
  return (
    (parts.length === 1 && valid(parts[0])) ||
    (parts.length === 2 && valid(parts[0]) && valid(parts[1]))
  );
}

/** Atom names whose value is the exact pair component grammar (§A4). */
const PAIR_ATOMS: Record<string, true> = { trkn: true, disk: true };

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
  // The advisory byte is read natively, never from a property/freeform slot
  // (ADR-010 decision 11). It is not in the standard atom table either.
  if (key === "rtng") return emptyToUndefined(handle.getMP4Item(key));
  // The pair atom renders the EFFECTIVE resolved value, including pending
  // component edits (plan §B1) — never the unfurled property overlay. The
  // exact atom read now carries the IntPair rendering on both backends, so
  // there is no property-projection fallback (review Important A1/B1).
  if (PAIR_ATOMS[key] === true) {
    if (handle.hasMP4Item !== undefined && !handle.hasMP4Item(key)) {
      return undefined;
    }
    return emptyToUndefined(handle.getMP4Item(key));
  }

  // A `----:` key is an exact atom: the effective freeform list answers it,
  // never a property slot (ADR-010 decision 8).
  if (key.startsWith("----:")) {
    return emptyToUndefined(handle.getMP4Item(key));
  }
  // Standard-atom detection is TagLib's FULL namePropertyMap, not the public
  // PROPERTIES table: `tvsn`/`tves`/`pgap`/`pcst`/`shwm` and friends are typed
  // items whose read is the property form (taglib-6ubi.19 carry-in).
  const property = MP4_ATOM_PROPERTY.get(key);
  if (property === undefined) {
    return emptyToUndefined(handle.getMP4Item(key));
  }
  // A standard atom must EXIST before the property surface renders it: a
  // freeform twin feeds the same property key and would answer for an atom
  // the file does not have (taglib-6ubi.19).
  if (handle.hasMP4Item !== undefined && !handle.hasMP4Item(key)) {
    return undefined;
  }
  return emptyToUndefined(handle.getProperty(property));
}

export function setMP4ItemOnHandle(
  handle: WasmFileHandle,
  format: FileType,
  key: string,
  value: string,
): void {
  assertMp4(handle, format);
  assertItemKey(key, "write");
  if (new TextEncoder().encode(value).byteLength > 1_048_576) {
    throw new MetadataError("write", "MP4 item values are limited to 1 MiB");
  }
  if (key === "rtng") {
    // The advisory path on both backends: the WASI handle's rtng special case
    // and the Emscripten wrapper's property override (ADR-010 decision 11).
    assertAdvisoryValue(value);
    if (value === "") handle.removeMP4Item(key);
    else handle.setMP4Item(key, value);
    return;
  }
  if (PAIR_ATOMS[key] === true && value !== "" && !isValidMp4PairValue(value)) {
    throw new MetadataError(
      "write",
      `"${key}" must be "n" or "n/t" with both components in 0..32767: got "${value}"`,
      key,
      { code: "INVALID_INPUT" },
    );
  }
  // A bare key that is neither a mapped atom nor a 4-character 4CC has no
  // storage form: reject instead of silently writing elsewhere (taglib-5y0s).
  if (!key.startsWith("----:") && !isMp4FourCC(key)) {
    throw new MetadataError(
      "write",
      `"${key}" is not an MP4 4CC atom name or a ----:mean:name freeform key`,
    );
  }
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
  if (key === "rtng") {
    handle.removeMP4Item(key);
    return;
  }
  if (!key.startsWith("----:") && !isMp4FourCC(key)) {
    throw new MetadataError(
      "write",
      `"${key}" is not an MP4 4CC atom name or a ----:mean:name freeform key`,
    );
  }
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
  handle.setMP4FreeformItems(items.map(toRawFreeformItem));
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
