/**
 * Shared millisecond wire normalization for timestamped channels (chapters,
 * SYLT lines, ETCO events): both backends receive non-negative integer ms.
 *
 * ID3v2 CHAP/SYLT/ETCO times are unsigned 32-bit milliseconds. MP4 chapter
 * limits come from the writer that owns the requested style: QuickTime uses a
 * fixed timescale of 1000 with unsigned 32-bit sample times (1 tick = 1 ms),
 * Nero stores signed 64-bit 100-nanosecond units (`ms * 10000`). "both" uses
 * the intersection of the two.
 */
import { invalidArgument } from "../errors/argument-error.ts";

export const ID3_TIME_MAX_MS = 4_294_967_295;
/** QuickTime: unsigned 32-bit sample times at a fixed timescale of 1000. */
export const MP4_QUICKTIME_CHAPTER_TIME_MAX_MS = 4_294_967_295;
/** Nero `chpl`: signed 64-bit 100-ns units -> floor(INT64_MAX / 10000). */
export const MP4_NERO_CHAPTER_TIME_MAX_MS = 922_337_203_685_477;

export type Mp4ChapterStyle = "quicktime" | "nero" | "both";

/** Maximum representable whole-millisecond start for the selected MP4 style. */
export function mp4ChapterTimeMaxMs(style: Mp4ChapterStyle): number {
  return style === "nero"
    ? MP4_NERO_CHAPTER_TIME_MAX_MS
    : MP4_QUICKTIME_CHAPTER_TIME_MAX_MS;
}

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
    throw invalidArgument(
      label,
      `The chapter ${label} must be a finite number of milliseconds: got ${value}`,
      { operation: "write" },
    );
  }
  return Math.min(maxMs, Math.max(0, Math.round(value)));
}
