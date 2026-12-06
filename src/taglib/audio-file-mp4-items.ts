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
import { mp4AtomWireKey } from "../constants/properties.ts";
import { MetadataError, UnsupportedFormatError } from "../errors.ts";

/** Throw unless the format is MP4/M4A. */
function assertMp4(handle: WasmFileHandle, format: FileType): void {
  if (!handle.isMP4()) {
    throw new UnsupportedFormatError(format, ["MP4", "M4A"]);
  }
}

export function getMP4ItemFromHandle(
  handle: WasmFileHandle,
  format: FileType,
  key: string,
): string | undefined {
  assertMp4(handle, format);
  // Symmetric with setMP4Item: standard atoms are read through the property
  // surface, which renders every item type. The Embind item reader handles
  // Int/StringList/Bool/Byte but not IntPair, so `trkn`/`disk` read back as
  // empty (taglib-uj2b).
  const wireKey = mp4AtomWireKey(key);
  const value =
    wireKey !== undefined
      ? handle.getProperty(wireKey)
      : handle.getMP4Item(key);
  return value === "" ? undefined : value;
}

export function setMP4ItemOnHandle(
  handle: WasmFileHandle,
  format: FileType,
  key: string,
  value: string,
): void {
  assertMp4(handle, format);
  if (new TextEncoder().encode(value).byteLength > 1_048_576) {
    throw new MetadataError("write", "MP4 item values are limited to 1 MiB");
  }
  // A STANDARD atom's item type is fixed by its NAME, not by how its value
  // looks: `trkn`/`disk` are int PAIRS and `©nam` is text. Only TagLib's own
  // item factory knows that mapping, so route standard atoms through the
  // property surface and let it choose. Guessing from the value string wrote an
  // Int item for an IntPair atom (silently dropped) and filed a text atom whose
  // value was all digits as an Int (taglib-uj2b). The dedicated item API stays
  // for FREEFORM atoms, where the exact name matters and the type is always
  // text.
  const wireKey = mp4AtomWireKey(key);
  if (wireKey !== undefined) {
    handle.setProperty(wireKey, value);
    return;
  }
  // A bare key that is neither a mapped atom nor a 4-character 4CC has no
  // storage form: reject instead of silently writing elsewhere (taglib-5y0s).
  if (!key.startsWith("----:") && !isMp4FourCC(key)) {
    throw new MetadataError(
      "write",
      `"${key}" is not an MP4 4CC atom name or a ----:mean:name freeform key`,
    );
  }
  // An empty value is the documented clear. Route it through removeMP4Item: on
  // WASI, setMP4Item alone only mutates the snapshot, so a foreign-mean or
  // non-UTF8 atom would survive the save — removeMP4Item is the path that
  // registers the exact-atom removal (taglib-65nm).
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
