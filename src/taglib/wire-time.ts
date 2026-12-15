/**
 * Shared millisecond wire normalization for timestamped channels (chapters,
 * SYLT lines, ETCO events): both backends receive non-negative integer ms.
 *
 * ID3v2 CHAP/SYLT/ETCO times are unsigned 32-bit milliseconds. MP4/Nero
 * chapters carry 64-bit millisecond times on disk, so the JS-safe integer
 * maximum is the honest cap for Chapter start times on MP4.
 */
import { MetadataError } from "../errors.ts";

export const ID3_TIME_MAX_MS = 4_294_967_295;
export const MP4_CHAPTER_TIME_MAX_MS = Number.MAX_SAFE_INTEGER;

export function wireTimeMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(ID3_TIME_MAX_MS, Math.max(0, Math.round(value)));
}

/**
 * Normalize one chapter timestamp for its container: non-finite numbers are
 * rejected (they cannot be ordered or inferred), finite values round to the
 * nearest millisecond and clamp into `[0, maxMs]`.
 */
export function chapterTimeMs(
  value: number,
  maxMs: number,
  label: string,
): number {
  if (!Number.isFinite(value)) {
    throw new MetadataError(
      "write",
      `Invalid chapter ${label}: expected a finite number of milliseconds, got ${value}`,
    );
  }
  return Math.min(maxMs, Math.max(0, Math.round(value)));
}
