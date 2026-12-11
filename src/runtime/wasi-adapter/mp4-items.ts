/**
 * MP4 operations over the WASI tag-data snapshot (taglib-saq6 split).
 *
 * The item/list APIs write through the atom-edit log (`mp4-item-edits.ts`);
 * this module re-exports that surface plus the read-only/write-directive
 * channels the reconstruct path still carries. The C++ shim consumes the
 * `_mp4ItemValues`/`_mp4ItemRemovals` directives at save time; the item APIs
 * no longer feed them (ADR-010 decision 4), retiring them is a later cleanup.
 */

/** Exact-name raw item writes staged for the next save (taglib-5y0s). */
export function getMp4ItemValues(
  tagData: Record<string, unknown> | null,
): Record<string, string> | undefined {
  return tagData?._mp4ItemValues as Record<string, string> | undefined;
}

/** Replace the exact-name raw item write directive. */
export function setMp4ItemValues(
  tagData: Record<string, unknown> | null,
  values: Record<string, string>,
): Record<string, unknown> {
  return { ...tagData, _mp4ItemValues: values };
}

/** The accumulated foreign-atom removals pending the next save. */
export function getMp4ItemRemovals(
  tagData: Record<string, unknown> | null,
): string[] | undefined {
  return tagData?._mp4ItemRemovals as string[] | undefined;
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

export { clearMp4ItemValues } from "./mp4-item-directives.ts";
export * from "./mp4-freeform.ts";
export * from "./mp4-item-edits.ts";
