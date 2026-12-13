/**
 * Audio metrics and format detection over the WASI tag-data snapshot.
 *
 * Pure functions over (tagData, fileData): the WasiFileHandle wrappers add
 * destruction guards and pass their fields. Extracted from file-handle.ts in
 * the taglib-1dfc split.
 */

import type {
  AudioCodec,
  AudioProperties,
  BitrateMode,
  ContainerFormat,
  MpegAudioProperties,
} from "../../types.ts";

/** A reported MPEG bitrate mode; anything else is not a mode. */
function bitrateMode(value: unknown): BitrateMode | undefined {
  return value === "CBR" || value === "VBR" || value === "ABR"
    ? value
    : undefined;
}

/**
 * Container string (from the C++ snapshot) to declared `FileType`. Every
 * `ContainerFormat` member has a key here except "unknown"; where the two
 * unions differ in spelling, this table carries the translation — "Shorten"
 * (container) is "SHN" (FileType). A container with no key falls through to
 * the magic-byte sniff and then to "unknown", so a missing key silently
 * degrades `getFormat()` on the WASI backend only (taglib-uat8).
 */
const CONTAINER_TO_FORMAT: Record<string, string> = {
  MP3: "MP3",
  ADTS: "AAC",
  MP4: "MP4",
  FLAC: "FLAC",
  OGG: "OGG",
  WAV: "WAV",
  AIFF: "AIFF",
  ASF: "ASF",
  APE: "APE",
  DSF: "DSF",
  DSDIFF: "DSDIFF",
  WavPack: "WV",
  MPC: "MPC",
  TTA: "TTA",
  Shorten: "SHN",
  MOD: "MOD",
  S3M: "S3M",
  IT: "IT",
  XM: "XM",
  Matroska: "MATROSKA",
};

/**
 * Formats inside the Ogg container. The container alone is not enough: three
 * of the four codecs TagLib reads there are declared FileType members of their
 * own ("OPUS", "OggFLAC", "SPEEX"), so Ogg Vorbis is the only flavour that
 * stays "OGG" (taglib-f6a3). Keyed by the snapshot's codec value.
 */
const OGG_CODEC_TO_FORMAT: Record<string, string> = {
  Opus: "OPUS",
  FLAC: "OggFLAC",
  Speex: "SPEEX",
};

/** `isEncrypted` default per format contract (taglib-rcz). */
function encryptionEntries(
  isEncrypted: unknown,
  containerFormat: ContainerFormat,
): { isEncrypted?: boolean } {
  if (isEncrypted === true) return { isEncrypted: true };
  if (containerFormat === "MP4" || containerFormat === "ASF") {
    return { isEncrypted: false };
  }
  return {};
}

/** The audio-properties block of the C++ snapshot, null when absent. */
export function getAudioProperties(
  tagData: Record<string, unknown> | null,
): AudioProperties | null {
  if (!tagData || !("sampleRate" in tagData)) return null;
  const d = tagData;
  const containerFormat = ((d.containerFormat as string) ||
    "unknown") as ContainerFormat;
  const mpegVersion = (d.mpegVersion as number) ?? 0;
  const formatVersion = (d.formatVersion as number) ?? 0;
  const mode = bitrateMode(d.bitrateMode);
  return {
    duration: (d.length as number) ?? 0,
    durationMs: (d.lengthMs as number) ?? 0,
    bitrate: (d.bitrate as number) ?? 0,
    sampleRate: (d.sampleRate as number) ?? 0,
    channels: (d.channels as number) ?? 0,
    bitsPerSample: (d.bitsPerSample as number) ?? 0,
    codec: ((d.codec as string) || "unknown") as AudioCodec,
    ...(typeof d.codecId === "string" && d.codecId.length > 0
      ? { codecId: d.codecId }
      : {}),
    containerFormat,
    isLossless: (d.isLossless as boolean) ?? false,
    ...(mpegVersion > 0
      ? { mpegVersion, mpegLayer: (d.mpegLayer as number) ?? 0 }
      : {}),
    ...(mode !== undefined ? { bitrateMode: mode } : {}),
    // isEncrypted: include it only when the parse reports true, or default it
    // for the two formats whose contract carries the flag; an explicit false
    // from any other format stays absent — the exact evaluation the
    // Emscripten adapter performs (taglib-rcz).
    ...encryptionEntries(d.isEncrypted, containerFormat),
    ...(formatVersion > 0 ? { formatVersion } : {}),
    ...(d.outputGainDb !== undefined
      ? { outputGainDb: d.outputGainDb as number }
      : {}),
    ...(typeof d.mpeg === "object" && d.mpeg !== null
      ? { mpeg: d.mpeg as MpegAudioProperties }
      : {}),
  };
}

/**
 * OGG codec sniffing from the first page payload: "OpusHead" (Opus),
 * 0x7F"FLAC" (FLAC-in-Ogg), "Speex   " (Speex), else Ogg Vorbis ("OGG").
 */
export function detectOggCodec(fileData: Uint8Array): string {
  if (fileData.length < 37) return "OGG";
  // OGG page header: "OggS" at 0, then header_type(1), granule(8),
  // serial(4), seq(4), crc(4), segments(1), segment_table(variable).
  // First page payload starts after 27 + segment_count bytes.
  const segCount = fileData[26];
  if (segCount === undefined) return "OGG";
  const payloadStart = 27 + segCount;
  if (fileData.length < payloadStart + 8) return "OGG";
  const sig = fileData.slice(payloadStart, payloadStart + 8);
  // Opus: payload starts with "OpusHead"
  const text = String.fromCodePoint(...sig);
  if (text === "OpusHead") return "OPUS";
  // FLAC-in-Ogg: the mapping header starts with 0x7F "FLAC" (the native
  // "fLaC" stream marker follows the mapping version).
  if (
    sig[0] === 0x7f &&
    sig[1] === 0x46 &&
    sig[2] === 0x4c &&
    sig[3] === 0x41 &&
    sig[4] === 0x43
  )
    return "OggFLAC";
  // Speex: the 5-char name padded to the 8-byte comment-header signature.
  if (text === "Speex   ") return "SPEEX";
  return "OGG";
}

/**
 * Format detection: container-based first (works for path and buffer modes),
 * magic-byte fallback for buffers.
 */
/** True when `bytes` holds `expected` at `at` (bounds-checked). */
function startsWithBytes(
  bytes: Uint8Array,
  expected: readonly number[],
  at = 0,
): boolean {
  if (bytes.length < at + expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[at + i] !== expected[i]) return false;
  }
  return true;
}

/** Container/codec fields carried by the snapshot, when present. */
function detectByContainer(
  tagData: Record<string, unknown> | null,
): string | undefined {
  const container = tagData?.containerFormat as string | undefined;
  if (!container) return undefined;
  const codec = tagData?.codec as string | undefined;
  if (container === "OGG" && codec && OGG_CODEC_TO_FORMAT[codec]) {
    return OGG_CODEC_TO_FORMAT[codec];
  }
  return CONTAINER_TO_FORMAT[container];
}

/** Magic-byte fallback for buffer mode. */
function detectByMagic(fileData: Uint8Array | null): string {
  if (!fileData || fileData.length < 8) return "unknown";
  if (fileData[0] === 0xff && (fileData[1] & 0xe0) === 0xe0) return "MP3";
  if (startsWithBytes(fileData, [0x49, 0x44, 0x33])) return "MP3";
  if (startsWithBytes(fileData, [0x66, 0x4c, 0x61, 0x43])) return "FLAC";
  if (startsWithBytes(fileData, [0x4f, 0x67, 0x67, 0x53])) {
    return detectOggCodec(fileData);
  }
  if (startsWithBytes(fileData, [0x52, 0x49, 0x46, 0x46])) return "WAV";
  // WavPack: "wvpk"
  if (startsWithBytes(fileData, [0x77, 0x76, 0x70, 0x6b])) return "WV";
  // TrueAudio: "TTA1"
  if (startsWithBytes(fileData, [0x54, 0x54, 0x41, 0x31])) return "TTA";
  // ASF/WMA: ASF header object GUID
  if (
    fileData.length >= 16 &&
    startsWithBytes(fileData, [0x30, 0x26, 0xb2, 0x75])
  ) {
    return "ASF";
  }
  // Matroska/WebM: EBML signature
  if (startsWithBytes(fileData, [0x1a, 0x45, 0xdf, 0xa3])) return "MATROSKA";
  if (startsWithBytes(fileData, [0x66, 0x74, 0x79, 0x70], 4)) return "MP4";
  return "unknown";
}

/**
 * Format detection: container-based first (works for path and buffer modes),
 * magic-byte fallback for buffers.
 */
export function getFormat(
  tagData: Record<string, unknown> | null,
  fileData: Uint8Array | null,
): string {
  return detectByContainer(tagData) ?? detectByMagic(fileData);
}

/** MP4 detection: containerFormat (path mode) or ftyp box (buffer mode). */
export function isMP4(
  tagData: Record<string, unknown> | null,
  fileData: Uint8Array | null,
): boolean {
  // Sniff ftyp when there are bytes to sniff (buffer mode). A path-mode handle
  // owns no bytes — its transport buffer is an empty array — so the parsed
  // container is the only authority there; treating that empty buffer as a
  // failed sniff made every MP4 item API throw UnsupportedFormatError.
  if (fileData && fileData.length >= 8) {
    const magic = fileData.slice(4, 8);
    return (
      magic[0] === 0x66 &&
      magic[1] === 0x74 &&
      magic[2] === 0x79 &&
      magic[3] === 0x70
    );
  }
  return (tagData?.containerFormat as string | undefined) === "MP4";
}
