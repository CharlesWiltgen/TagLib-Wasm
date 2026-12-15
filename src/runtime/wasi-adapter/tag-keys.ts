/**
 * Internal key classification for the WASI tag-data snapshot.
 *
 * AUDIO_KEYS and INTERNAL_KEYS are excluded from the property surface
 * (getProperties); preserveEmptyValues keeps empty-string fields alive for
 * the save round-trip (taglib-yc1x). Extracted from file-handle.ts in the
 * taglib-1dfc split.
 */

/** Audio metrics emitted by the C++ read path, not tag properties. */
export const AUDIO_KEYS = new Set([
  "bitrate",
  "bitrateMode",
  "bitsPerSample",
  "channels",
  "codec",
  "codecId",
  "containerFormat",
  "fileFormat",
  "formatVersion",
  "isEncrypted",
  "isLossless",
  "duration",
  "length",
  "lengthMs",
  "mpeg",
  "mpegLayer",
  "mpegVersion",
  "outputGainDb",
  "sampleRate",
]);

/** Structured fields and write-time directives, never properties. */
export const INTERNAL_KEYS = new Set([
  // Live TagLib tag() scalar getters (title/artist/album/year/track/...).
  "_tag",
  "pictures",
  "ratings",
  "lyrics",
  "chapters",
  "synchronizedLyrics",
  "eventTimingCodes",
  "_mp4ChapterStyle",
  "bextData",
  "ixml",
  // Exact-name raw MP4 items (taglib-5y0s): a read map and a write directive.
  "_mp4Items",
  // Typed MP4 freeform values (taglib-gja): the read snapshot's freeform
  // list. Read state only; exact item writes use _mp4AtomEdits.
  "_mp4Freeform",
  // Exact MP4 atom edit operations applied by C++.
  "_mp4AtomEdits",
  // FLAC ID3v1/v2 presence flags.
  "id3Tags",
]);

/**
 * A frame that exists holding an empty string is not the same state as no frame
 * at all, and the live read projection must say so — otherwise the property
 * map sees the field as absent, and a later write can drop a frame the caller
 * never touched (taglib-yc1x).
 *
 * The C++ read projection emits a single value as a bare string, and both
 * `cleanObject` and `getProperties` drop a bare `""`. An ARRAY containing `""`
 * already survives every one of those layers, so promoting the bare form to
 * `[""]` here carries the value end to end without touching the encoder or the
 * decoder.
 *
 * This only concerns readable tag properties: audio metrics and the internal
 * read/write channels keep their own shapes.
 */
export function preserveEmptyValues(
  data: Record<string, unknown>,
): Record<string, unknown> {
  for (const [key, value] of Object.entries(data)) {
    if (value !== "") continue;
    if (AUDIO_KEYS.has(key) || INTERNAL_KEYS.has(key)) continue;
    Object.defineProperty(data, key, {
      value: [""],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return data;
}
