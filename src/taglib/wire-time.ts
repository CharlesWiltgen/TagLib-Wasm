/**
 * Shared millisecond wire normalization for timestamped channels (chapters,
 * SYLT lines, ETCO events): both backends receive non-negative integer ms.
 */
export function wireTimeMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(4_294_967_295, Math.max(0, Math.round(value)));
}
