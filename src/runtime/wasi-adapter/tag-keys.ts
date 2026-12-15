/**
 * Internal key classification for the WASI live read projection.
 *
 * AUDIO_KEYS and INTERNAL_KEYS are excluded from the property surface
 * (getProperties); preserveEmptyValues keeps empty-string fields alive in the
 * projection cache (taglib-yc1x).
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

/** Structured fields emitted by the read projection, never properties. */
export const INTERNAL_KEYS = new Set([
  // Live TagLib tag() scalar getters (title/artist/album/year/track/...).
  "_tag",
  "pictures",
  "ratings",
  "lyrics",
  "chapters",
  "synchronizedLyrics",
  "eventTimingCodes",
  "bextData",
  "ixml",
  // Exact-name raw MP4 items (taglib-5y0s). Writes travel through the
  // _mp4AtomEdits structured write verb, never through a read key.
  "_mp4Items",
  // Typed MP4 freeform values (taglib-gja): the read projection's freeform
  // list (writes also use _mp4AtomEdits).
  "_mp4Freeform",
  // FLAC ID3v1/v2 presence flags.
  "id3Tags",
]);

/**
 * A frame that exists holding an empty string is not the same state as no frame
 * at all, and the live read projection must say so — otherwise property
 * consumers see the field as absent, and a later write can drop a frame the
 * caller never touched (taglib-yc1x).
 *
 * The C++ read projection emits a single value as a bare string. Promoting a
 * bare `""` to the one-element list `[""]` keeps the value-list shape for every
 * readable property in the projection cache without touching the encoder or the
 * decoder.
 *
 * This only concerns readable tag properties: audio metrics and the internal
 * read channels keep their own shapes.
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
