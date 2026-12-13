/**
 * The non-freeform side of a WASI property write: the RATING mirror, the
 * native rtng item, and the written-value record a rebuild copies.
 */

import type { RawMP4ItemEntry } from "./tag-keys.ts";
import { canonicalField } from "../../taglib/mp4-atom-edits.ts";
import {
  encodeText,
  syncRatingsFromAtom,
  type AtomEditState,
} from "./mp4-effective-state.ts";
import type { PropertyWriteEntries } from "../../taglib/mp4-freeform-writes.ts";

/** RATING mirrors the write; the advisory keeps its native item in step. */
export function applySpecialFields(
  state: AtomEditState,
  entries: PropertyWriteEntries,
  cleared: ReadonlySet<string>,
): void {
  for (const [key, values] of Object.entries(entries)) {
    const field = canonicalField(key);
    if (field === "RATING") {
      const first = (values ?? []).find((value) => value !== "");
      syncRatingsFromAtom(
        state,
        cleared.has(field) || first === undefined
          ? []
          : [
              {
                mean: "com.apple.iTunes",
                name: "RATING",
                type: 1,
                value: encodeText(first),
              },
            ],
      );
    }
    if (field === "itunesAdvisory") {
      const items = {
        ...(state.tagData?._mp4Items as
          | Record<string, RawMP4ItemEntry>
          | undefined),
      };
      const value = (values ?? []).find((v) => v !== "");
      if (value === undefined) delete items.rtng;
      else items.rtng = { value };
      state.tagData = { ...state.tagData, _mp4Items: items };
    }
  }
}

export function recordWrittenValues(
  state: AtomEditState,
  entries: PropertyWriteEntries,
  cleared: ReadonlySet<string>,
): void {
  for (const [key, values] of Object.entries(entries)) {
    // `_`-prefixed keys are write-time directives (`_mp4ItemNames`), not
    // fields; the rebuild recomputes them from the changed keys.
    if (key.startsWith("_")) continue;
    const field = canonicalField(key);
    if (cleared.has(field) || values === undefined || values.length === 0) {
      state.writtenFields.set(field, null);
    } else {
      state.writtenFields.set(field, [...values]);
    }
    // This is a property-map write; a typed setter's earlier scope must not
    // survive it (MP4 is single-tag, but a save-as rebuild replays through
    // the scope).
    state.tagSetFields.delete(field);
  }
}
