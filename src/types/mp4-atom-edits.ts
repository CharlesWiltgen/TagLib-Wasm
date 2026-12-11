/**
 * Boundary types for the WASI MP4 atom-edit log (ADR-010 decisions 4/10).
 *
 * The log crosses the Wasm boundary as `_mp4AtomEdits`: an array of
 * `[key, type, values]` entries, one per atom, last write wins. These types are
 * shared by `src/wasm.ts` and the WASI adapter so the accessor declarations can
 * live where the 250-line limit allows.
 */

import type { RawMP4FreeformItem } from "./tags.ts";

/**
 * One wire log entry: the caller's exact atom key, its AtomDataType code, and
 * the raw data values (empty removes the atom). Test-only handles may carry a
 * deliberately malformed shape to prove the C++ reader rejects it.
 */
export type MP4AtomEditWire = readonly [
  key: string,
  type: number,
  values: readonly Uint8Array[],
];

/**
 * The property value a write carried, per canonical field; `null` means the
 * write cleared the field. Copied across a reconstruct instead of the
 * overlaid read (ADR-010 decision 10).
 */
export type EditedFieldValues = Readonly<
  Record<string, readonly string[] | null>
>;

/**
 * The MP4 editable-state accessors a `FileHandle` gains (ADR-010 decision 10).
 * Declared here, not in `wasm.ts`, so the boundary-type module stays inside the
 * repo's 250-line target; `FileHandle` extends this interface.
 */
export interface MP4AtomEditAccessors {
  /** Pending atom edits, one per atom (last write wins). */
  getMp4AtomEdits?(): MP4AtomEditWire[];
  /** Replace the pending log (a reconstruct copies the source's log last). */
  setMp4AtomEdits?(edits: readonly MP4AtomEditWire[]): void;
  /** The written property value per field, for reconstruct copying. */
  getEditedFields?(): EditedFieldValues;
  /** Fields a typed `tag()` setter (or comment) wrote; replay via setTagData. */
  getTypedFields?(): readonly string[];
  /** The un-overlaid `_mp4Freeform` read list (rebuild copying). */
  getRawMp4FreeformItems?(): RawMP4FreeformItem[];
  setRawMp4FreeformItems?(items: readonly RawMP4FreeformItem[]): void;
}
