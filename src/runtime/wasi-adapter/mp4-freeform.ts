/**
 * MP4 freeform helpers shared by the WASI write path (taglib-saq6 split).
 *
 * The item/list APIs now write through the atom-edit log (ADR-010 decision 4);
 * this module keeps the two helpers the write path still uses: the exact atom
 * a property write lands in, and the settle-time clearing of the legacy
 * `_mp4FreeformDirty` directive.
 */

import { fromTagLibKey, PROPERTIES } from "../../constants/properties.ts";
import type { RawMP4FreeformItem } from "../../types/tags.ts";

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
