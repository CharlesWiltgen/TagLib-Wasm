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
