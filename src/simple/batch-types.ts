/** Shared batch operation types (taglib-hjkn read/write split). */

/** Configuration for batch processing operations. */
export interface BatchOptions {
  concurrency?: number;
  continueOnError?: boolean;
  /**
   * Called as each input finishes, in completion order (not input order; the
   * returned `items` array is always in input order).
   */
  onProgress?: (processed: number, total: number, currentFile: string) => void;
  /** AbortSignal to cancel the batch operation between chunks. */
  signal?: AbortSignal;
  /**
   * Raw WIRE keys (e.g. "CATALOGNUMBER") to surface per item under
   * `extraProperties`, for keys outside the modeled typed set (taglib-3s1f).
   * The PropertyMap is already fetched per file, so this costs no extra
   * opens on either backend. Absent keys are omitted, not empty arrays.
   */
  includeProperties?: string[];
}

/** Discriminated union result for a single file in a batch operation. */
export type BatchItem<T> =
  | { status: "ok"; path: string; data: T }
  | { status: "error"; path: string; error: Error };

/** Result of a batch operation containing all items and timing. */
export interface BatchResult<T> {
  items: BatchItem<T>[];
  duration: number;
}
