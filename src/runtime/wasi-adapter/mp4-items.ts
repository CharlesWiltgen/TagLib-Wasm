/**
 * MP4 operations over the WASI tag-data snapshot (taglib-saq6 split).
 *
 * The item/list APIs write through the atom-edit log (`mp4-item-edits.ts`);
 * this module re-exports that surface plus the read-only/write-directive
 * channels the reconstruct path still carries. The C++ shim consumes the
 * `_mp4ItemValues`/`_mp4ItemRemovals` directives at save time; the item APIs
 * no longer feed them (ADR-010 decision 4), retiring them is a later cleanup.
 */

/** Replace the exact-name raw item write directive. */
export function setMp4ItemValues(
  tagData: Record<string, unknown> | null,
  values: Record<string, string>,
): Record<string, unknown> {
  return { ...tagData, _mp4ItemValues: values };
}

/** Replace the pending foreign-atom removal list. */
export function setMp4ItemRemovals(
  tagData: Record<string, unknown> | null,
  removals: string[],
): Record<string, unknown> {
  return {
    ...tagData,
    _mp4ItemRemovals: [...new Set(removals)],
  };
}

export * from "./mp4-item-edits.ts";
