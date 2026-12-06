/**
 * Typed MP4 freeform channel over the WASI tag-data snapshot (taglib-saq6
 * split): the `_mp4Freeform` list and its PropertyMap mirrors.
 */

import { fromTagLibKey, PROPERTIES } from "../../constants/properties.ts";
import type { RawMP4FreeformItem } from "../../types/tags.ts";

/**
 * Split a full `----:mean:name` atom key, or undefined when malformed. Split at
 * the first colon after the prefix: the name may itself contain colons.
 */
function splitFreeformAtom(
  atomKey: string,
): { mean: string; name: string } | undefined {
  const sep = atomKey.indexOf(":", 5);
  if (sep === -1) return undefined;
  return { mean: atomKey.slice(5, sep), name: atomKey.slice(sep + 1) };
}

/** Typed MP4 freeform entries carried by the snapshot (taglib-gja). */
export function getMP4FreeformItems(
  tagData: Record<string, unknown> | null,
): RawMP4FreeformItem[] {
  const raw = tagData?._mp4Freeform;
  return Array.isArray(raw) ? (raw as RawMP4FreeformItem[]) : [];
}

/** Minimal PROPERTIES entry shape needed to classify a property's MP4 form. */
interface PropertyMetaLike {
  mappings?: { mp4?: unknown };
}

/**
 * The exact MP4 freeform atom a property write lands in, or `undefined` for a
 * standard item. TagLib writes a property with no MP4 mapping as
 * `----:com.apple.iTunes:<wireKey>`; one with a standard mapping ("©nam",
 * "trkn", ...) is not a freeform atom at all.
 */
export function freeformAtomForProperty(wireKey: string): string | undefined {
  if (wireKey.startsWith("_") || wireKey.startsWith("----:")) return undefined;
  const table = PROPERTIES as Record<string, PropertyMetaLike>;
  const meta = table[fromTagLibKey(wireKey)] ?? table[wireKey];
  const atom = meta?.mappings?.mp4;
  if (typeof atom === "string") {
    return atom.startsWith("----:") ? atom : undefined;
  }
  return `----:com.apple.iTunes:${wireKey}`;
}

/**
 * Keep the typed channel in step with a freeform-backed property write.
 *
 * The two views must agree: `setMP4FreeformItems` replaces every freeform
 * atom, so a slot written through the property surface has to be visible to
 * it; and after a binary atom is overwritten by a property write,
 * `getMP4FreeformItems` must not keep serving the binary value. No dirty flag
 * is set here — the property surface owns the value, this only mirrors it.
 */
export function mirrorFreeformPropertyWrite(
  tagData: Record<string, unknown> | null,
  wireKey: string,
  values: readonly string[],
): Record<string, unknown> {
  const base = tagData ?? {};
  const atom = freeformAtomForProperty(wireKey);
  if (atom === undefined) return base;
  const parts = splitFreeformAtom(atom);
  if (parts === undefined) return base;
  const kept = getMP4FreeformItems(base).filter(
    (entry) => entry.mean !== parts.mean || entry.name !== parts.name,
  );
  const added = values
    .filter((value) => value !== "")
    .map((value) => ({
      mean: parts.mean,
      name: parts.name,
      type: 1,
      value: new TextEncoder().encode(value),
    }));
  return { ...base, _mp4Freeform: [...kept, ...added] };
}

/**
 * Keep the property slots a typed list owns in sync with it. Without this a
 * typed write only wins on the save that applies the directive; the stale
 * property slot is what the next save ships (taglib-gja review).
 */
function syncFreeformPropertySlots(
  tagData: Record<string, unknown> | null,
  oldItems: readonly RawMP4FreeformItem[],
  newItems: readonly RawMP4FreeformItem[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...tagData };
  const clearSlot = (item: RawMP4FreeformItem) => {
    // Only com.apple.iTunes is representable in the PropertyMap. A foreign-mean
    // atom belongs to the typed channel alone: clearing its bare-name slot
    // would delete an unrelated Apple atom that happens to share the name.
    if (item.mean !== "com.apple.iTunes") return;
    const upper = item.name.toUpperCase();
    delete next[upper];
    delete next[fromTagLibKey(upper)];
  };
  for (const item of oldItems) clearSlot(item);
  for (const item of newItems) clearSlot(item);
  // One atom can carry several values. The PropertyMap expresses a StringList,
  // so mirror the whole group — writing one slot per item left only the last
  // value, and with the typed apply now running first that single value would
  // overwrite the group on the same save.
  const utf8Slots = new Map<string, string[]>();
  for (const item of newItems) {
    // Only UTF-8 is representable in the PropertyMap; binary/typed values
    // ride the directive alone.
    if (item.type === 1 && item.mean === "com.apple.iTunes") {
      const key = fromTagLibKey(item.name.toUpperCase());
      const values = utf8Slots.get(key) ?? [];
      values.push(new TextDecoder().decode(item.value));
      utf8Slots.set(key, values);
    }
  }
  for (const [key, values] of utf8Slots) next[key] = values;
  return next;
}

/** Stage a full replacement of the typed freeform channel. */
export function setMP4FreeformItems(
  tagData: Record<string, unknown> | null,
  items: readonly RawMP4FreeformItem[],
): Record<string, unknown> {
  const next = syncFreeformPropertySlots(
    tagData,
    getMP4FreeformItems(tagData),
    items,
  );
  return { ...next, _mp4Freeform: items, _mp4FreeformDirty: true };
}

/** Clear the write directive after a successful save (idempotent). */
export function clearMP4FreeformDirty(
  tagData: Record<string, unknown> | null,
): Record<string, unknown> {
  if (tagData?._mp4FreeformDirty === undefined) {
    return tagData ?? {};
  }
  // A non-UTF-8 item has no PropertyMap representation, so keeping the
  // directive is what prevents the next save from replacing it with the
  // (necessarily absent or lossy) property slot.
  const items = tagData._mp4Freeform;
  if (
    Array.isArray(items) &&
    items.some((item) => (item as RawMP4FreeformItem).type !== 1)
  ) {
    return tagData;
  }
  const next = { ...tagData };
  delete next._mp4FreeformDirty;
  return next;
}

/** Upsert one freeform atom in the typed list (empty value deletes it). */
export function upsertFreeformAtom(
  tagData: Record<string, unknown>,
  atomKey: string,
  value: string,
): Record<string, unknown> {
  const parts = splitFreeformAtom(atomKey);
  if (parts === undefined) return tagData;
  const kept = getMP4FreeformItems(tagData).filter(
    (entry) => entry.mean !== parts.mean || entry.name !== parts.name,
  );
  return {
    ...tagData,
    _mp4Freeform:
      value === ""
        ? kept
        : [
            ...kept,
            {
              mean: parts.mean,
              name: parts.name,
              type: 1,
              value: new TextEncoder().encode(value),
            },
          ],
  };
}

/** Drop one freeform atom from the typed list, if present. */
export function withoutFreeformAtom(
  tagData: Record<string, unknown>,
  atomKey: string,
): Record<string, unknown> {
  const parts = splitFreeformAtom(atomKey);
  if (parts === undefined) return tagData;
  const freeform = getMP4FreeformItems(tagData);
  const kept = freeform.filter(
    (entry) => entry.mean !== parts.mean || entry.name !== parts.name,
  );
  return kept.length === freeform.length
    ? tagData
    : { ...tagData, _mp4Freeform: kept };
}
