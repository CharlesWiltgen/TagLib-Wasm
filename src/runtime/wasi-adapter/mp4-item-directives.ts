/**
 * MP4 item write directives over the WASI tag-data snapshot (taglib-saq6
 * split). These keys are consumed by the C++ shim at save time, not by the
 * PropertyMap.
 */

/** Clear the consumed exact-name item directive after a successful save. */
export function clearMp4ItemValues(
  tagData: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (tagData?._mp4ItemValues === undefined) return tagData;
  const next = { ...tagData };
  delete next._mp4ItemValues;
  return next;
}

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
