/**
 * MP4 read surface over the live read projection.
 *
 * The projection carries every non-freeform item under `_mp4Items` and the
 * typed freeform list under `_mp4Freeform`, both generated from the live
 * MP4::Tag. Exact-atom existence is therefore a map lookup, never a property
 * slot: a freeform twin must not answer for an atom the file does not have.
 */

import type { RawMP4FreeformItem } from "../../types/tags.ts";
import { splitFreeformAtom } from "../../taglib/mp4-atom-fields.ts";

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

interface ItemEntry {
  value?: unknown;
  property?: string;
}

function itemMap(tagData: Record<string, unknown>): Record<string, ItemEntry> {
  const items = tagData._mp4Items;
  return typeof items === "object" && items !== null
    ? (items as Record<string, ItemEntry>)
    : {};
}

export function freeformItems(
  tagData: Record<string, unknown>,
): RawMP4FreeformItem[] {
  const items = tagData._mp4Freeform;
  if (!Array.isArray(items)) return [];
  return (items as RawMP4FreeformItem[]).map((item) => ({
    ...item,
    value: new Uint8Array(item.value),
  }));
}

function exactFreeformItem(
  tagData: Record<string, unknown>,
  key: string,
): RawMP4FreeformItem | undefined {
  const parts = splitFreeformAtom(key);
  if (parts === undefined) return undefined;
  return freeformItems(tagData).find(
    (item) => item.mean === parts.mean && item.name === parts.name,
  );
}

/** The property key TagLib maps this exact atom to, when any. */
export function itemProperty(
  tagData: Record<string, unknown>,
  key: string,
): string | undefined {
  return itemMap(tagData)[key]?.property;
}

/** `getMP4Item`: the exact atom's string form, never a field's value. */
export function getMP4Item(
  tagData: Record<string, unknown>,
  key: string,
): string {
  if (key.startsWith("----:")) {
    const item = exactFreeformItem(tagData, key);
    return item?.type === 1 ? decoder.decode(item.value) : "";
  }
  const value = itemMap(tagData)[key]?.value;
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : "";
}

/** Exact-atom existence: the raw item map or the typed freeform list. */
export function hasMP4Item(
  tagData: Record<string, unknown>,
  key: string,
): boolean {
  if (key.startsWith("----:")) {
    return exactFreeformItem(tagData, key) !== undefined;
  }
  return itemMap(tagData)[key] !== undefined;
}

/** The RATING freeform atom's text, when the file holds one. */
export function ratingAtomText(
  tagData: Record<string, unknown>,
): string | undefined {
  const item = freeformItems(tagData).find(
    (entry) => entry.mean === "com.apple.iTunes" && entry.name === "RATING",
  );
  return item?.type === 1 ? decoder.decode(item.value) : undefined;
}
