/**
 * Audio metrics and native file-type projection over the WASI snapshot.
 *
 * The snapshot carries the canonical `fileFormat` projected by the shared C++
 * native-file-type routine; this module only narrows the snapshot fields into
 * the public `AudioProperties` shape. Extracted from file-handle.ts in the
 * taglib-1dfc split.
 */

import type {
  AudioCodec,
  AudioProperties,
  ContainerFormat,
  MpegAudioProperties,
} from "../../types.ts";
import { isBitrateMode } from "../../utils/bitrate-mode.ts";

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
  const bitrateMode = d.bitrateMode;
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
    // isEncrypted: include it only when the parse reports true, or default it
    // for the two formats whose contract carries the flag; an explicit false
    // from any other format stays absent — the exact evaluation the
    // Emscripten adapter performs (taglib-rcz).
    ...encryptionEntries(d.isEncrypted, containerFormat),
    ...(formatVersion > 0 ? { formatVersion } : {}),
    ...(typeof bitrateMode === "string" && isBitrateMode(bitrateMode)
      ? { bitrateMode }
      : {}),
    ...(d.outputGainDb !== undefined
      ? { outputGainDb: d.outputGainDb as number }
      : {}),
    ...(typeof d.mpeg === "object" && d.mpeg !== null
      ? { mpeg: d.mpeg as MpegAudioProperties }
      : {}),
  };
}

/** The canonical native file type carried by the live snapshot. */
export function getFormat(tagData: Record<string, unknown> | null): string {
  const format = tagData?.fileFormat;
  return typeof format === "string" && format.length > 0 ? format : "unknown";
}
