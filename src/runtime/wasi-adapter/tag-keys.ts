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

/** One exact-name MP4 item in the read snapshot (taglib-5y0s). */
export type RawMP4ItemEntry = {
  value: string;
  /** PropertyMap key TagLib maps the atom to, when there is one. */
  property?: string;
};

/** Structured fields and write-time directives, never properties. */
export const INTERNAL_KEYS = new Set([
  "pictures",
  "ratings",
  "lyrics",
  "chapters",
  "synchronizedLyrics",
  "eventTimingCodes",
  "_mp4ChapterStyle",
  "bextData",
  "ixml",
  // Exact MP4 atom names for the write path, not a readable property.
  "_mp4ItemNames",
  // Foreign-mean MP4 atom names to delete at save (taglib-65nm): a write-time
  // directive, never a property.
  "_mp4ItemRemovals",
  // Exact-name raw MP4 items (taglib-5y0s): a read map and a write directive.
  "_mp4Items",
  "_mp4ItemValues",
  // Typed MP4 freeform values (taglib-gja): raw entries, never properties.
  "_mp4Freeform",
  // Explicit typed-freeform replacement requested by setMP4FreeformItems.
  "_mp4FreeformDirty",
  // The ordered MP4 atom-edit log replayed by C++ as the last save mutation.
  "_mp4AtomEdits",
]);

/**
 * A frame that exists holding an empty string is not the same state as no frame
 * at all, and the read snapshot must say so — otherwise the save cannot carry
 * the value back, `setProperties()` sees the field as absent, and TagLib deletes
 * a frame the caller never touched (taglib-yc1x).
 *
 * The C++ encoder emits a single value as a bare string, and both `cleanObject`
 * and `getProperties` drop a bare `""`. An ARRAY containing `""` already
 * survives every one of those layers, so promoting the bare form to `[""]` here
 * carries the value end to end without touching the encoder or the decoder.
 *
 * This only concerns readable tag properties: audio metrics and the internal
 * write-time channels keep their own shapes.
 */
export function preserveEmptyValues(
  data: Record<string, unknown>,
): Record<string, unknown> {
  for (const [key, value] of Object.entries(data)) {
    if (value !== "") continue;
    if (AUDIO_KEYS.has(key) || INTERNAL_KEYS.has(key)) continue;
    if (key.startsWith("----:")) continue;
    data[key] = [""];
  }
  return data;
}

/**
 * Structured channels the C++ save rebuilds from the snapshot, with the wire
 * keys each one owns. The snapshot cannot represent everything a file holds
 * (picture dimensions, CHAP sub-frames, a Nero chpl atom, a 0-100 Xiph
 * rating), so a channel the caller did not change must not be sent: C++ leaves
 * a channel whose key is absent untouched.
 */
export const CHANNEL_KEYS = {
  pictures: ["pictures"],
  ratings: ["ratings"],
  chapters: ["chapters", "_mp4ChapterStyle"],
  synchronizedLyrics: ["synchronizedLyrics"],
  eventTimingCodes: ["eventTimingCodes"],
  bextData: ["bextData"],
  ixml: ["ixml"],
} as const;

export type StructuredChannel = keyof typeof CHANNEL_KEYS;

export function isStructuredChannel(name: string): name is StructuredChannel {
  return Object.hasOwn(CHANNEL_KEYS, name);
}

/** The snapshot to send at save: every key except those of clean channels. */
export function withoutCleanChannels(
  tagData: Record<string, unknown>,
  dirty: ReadonlySet<StructuredChannel>,
): Record<string, unknown> {
  const outgoing = { ...tagData };
  for (const [channel, keys] of Object.entries(CHANNEL_KEYS)) {
    if (dirty.has(channel as StructuredChannel)) continue;
    for (const key of keys) delete outgoing[key];
  }
  return outgoing;
}
