/**
 * Internal key classification for the WASI live read projection.
 *
 * AUDIO_KEYS and INTERNAL_KEYS are excluded from the property surface
 * (getProperties).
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
