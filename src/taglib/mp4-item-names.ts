/**
 * Reserved property-map key carrying exact MP4 atom names to the C++ write path.
 *
 * NOT a property and NOT handle state: it is a write-time directive recomputed at
 * each write site from the PROPERTIES table, so it needs no stored registry —
 * but every write site that builds a property map must add it, or MP4 freeform
 * atoms get TagLib's upper-cased name (taglib-bnhl). Sites:
 * `BaseAudioFileImpl.setProperties`/`setProperty`.
 */
export const MP4_ITEM_NAMES_KEY = "_mp4ItemNames";

/** Write-time directive telling the native MP4 property writer the write kind. */
export const MP4_WRITE_KIND_KEY = "_mp4WriteKind";

/** The property-surface write kind the native MP4 writer needs. */
export type MP4PropertyWriteKind =
  | "propertyMap"
  | "typedSetter"
  | "singleProperty"
  | "comment";
