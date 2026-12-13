/**
 * Batch write operations (taglib-hjkn split): tag updates and mutator-based
 * edits, sharing one per-file driver.
 */

import type { AudioFile } from "../taglib.ts";
import type { TagInput } from "../types.ts";
import { fromTagLibKey } from "../constants/properties.ts";
import { mergeTagUpdatesInto } from "../utils/tag-mapping.ts";
import { withAudioFileSaveToFile } from "./with-audio-file.ts";
import { getTagLib } from "./config.ts";
import type { BatchItem, BatchOptions, BatchResult } from "./batch-types.ts";

/** One file to update in a {@link writeTagsBatch} call. */
export interface WriteTagUpdate {
  /** File path on disk; the file is updated in place. */
  path: string;
  /**
   * Partial typed tag fields to merge with the file's existing metadata. An
   * empty object performs a save with no tag changes (a no-op rewrite).
   */
  tags?: Partial<TagInput>;
  /**
   * Raw WIRE-key map, merged verbatim — the same shape and rule as the Full
   * API's `setProperties` (taglib-pmhp review): keys outside the typed
   * TagInput surface (barcode, unmodeled TXXX fields) ride here, and an
   * EMPTY ARRAY removes the key (the qyw2/nc5 clearing contract; no
   * empty-string carrier). Applied in the same single save as `tags`;
   * entries here take precedence over `tags` for the same normalized key,
   * including one track/disc component supplied under a different spelling.
   * Track/disc components follow the same staging and rejection contract as
   * the Full API: `0`/`""` are literal values, an empty list clears, and a
   * tag-dependent ambiguity rejects the save with `MetadataError`
   * (`details.code === "AMBIGUOUS_VALUE"`). Writes are verbatim: unlike the
   * typed `tags` channel (which clears the legacy YEAR field when DATE is
   * set), a raw `properties` write does not reconcile related keys — exactly
   * like the Full API's `setProperties`.
   */
  properties?: Record<string, string[]>;
}

type WriteEntry = WriteTagUpdate | string;

/** The track/disc component a pair spelling names (two spellings per part). */
function componentIdentity(key: string): string | undefined {
  const upper = key.toUpperCase();
  const family =
    upper.startsWith("TRACK") || upper === "TOTALTRACKS" || upper === "TRACKNUM"
      ? "track"
      : upper.startsWith("DISC") || upper === "TOTALDISCS"
        ? "disc"
        : undefined;
  if (family === undefined) return undefined;
  const total =
    upper.includes("TOTAL") || upper === "TRACKTOTAL" || upper === "DISCTOTAL";
  return `${family}:${total ? "total" : "number"}`;
}

function entryPath(entry: WriteEntry): string {
  return typeof entry === "string" ? entry : entry.path;
}

/**
 * Shared batch-write driver: the read-side executeBatch contract applied to
 * writes (taglib-pmhp). Per-file try/catch with ok/error items, abort between
 * chunks (never mid-save), progress after each file, input-order-preserving
 * results. Saves write in place: a file that fails during its save may be left
 * partially written.
 */
async function executeWriteBatch(
  entries: WriteEntry[],
  options: BatchOptions,
  writer: (path: string) => Promise<void>,
): Promise<BatchResult<void>> {
  if (entries.length === 0) return { items: [], duration: 0 };
  // Mirror executeBatch: initialize BEFORE the loop so a Wasm init failure
  // rejects the batch instead of surfacing as a per-file error item under
  // the default continueOnError.
  await getTagLib();
  const startTime = Date.now();
  const {
    concurrency = 4,
    continueOnError = true,
    onProgress,
    signal,
  } = options;
  const items: BatchItem<void>[] = [];
  let processed = 0;
  const total = entries.length;

  for (let i = 0; i < entries.length; i += concurrency) {
    signal?.throwIfAborted();
    const chunk = entries.slice(i, i + concurrency);
    const chunkPromises = chunk.map(async (entry, idx) => {
      const index = i + idx;
      const path = entryPath(entry);
      try {
        await writer(path);
        items[index] = { status: "ok", path, data: undefined };
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        items[index] = { status: "error", path, error: err };
        if (!continueOnError) throw err;
      }
      processed++;
      onProgress?.(processed, total, path);
    });
    await Promise.all(chunkPromises);
  }
  return { items, duration: Date.now() - startTime };
}

/**
 * Apply tag updates to multiple files with configurable concurrency.
 *
 * The batch write counterpart to {@link readTagsBatch}: same
 * {@link BatchOptions} contract (concurrency, continueOnError, onProgress,
 * signal). Each file is updated in ONE save via a single `setProperties`
 * fold: the typed `tags` merge ({@link mergeTagUpdatesInto} — the same
 * semantics as {@link applyTagsToFile}) plus the raw wire-key `properties`
 * entries. Saves write in place: a file that fails during its save may be left
 * partially written.
 *
 * @param updates - Per-file tag updates; a path may appear more than once
 *   (the last update for a path wins).
 * @param options - Batch processing options (concurrency, error handling,
 *   progress, abort).
 * @returns A `BatchItem` per update in input order plus total duration in ms.
 * @throws If `continueOnError` is `false` and any file fails to process.
 */
export async function writeTagsBatch(
  updates: WriteTagUpdate[],
  options: BatchOptions = {},
): Promise<BatchResult<void>> {
  const byPath = new Map(updates.map((u) => [u.path, u]));
  return executeWriteBatch(updates, options, (path) =>
    withAudioFileSaveToFile(path, (audioFile) => {
      const update = byPath.get(path)!;
      const merged =
        update.tags !== undefined ? mergeTagUpdatesInto(update.tags) : {};
      // Only TAG-derived keys are overridden by a `properties` entry for the
      // same component: two spellings supplied inside `properties` both
      // survive to the reducer, which applies canonical-over-alias rank
      // (review Important A3/F1).
      const tagKeys = new Set(Object.keys(merged));
      // Raw wire-key entries fold into the same map so one setProperties call
      // carries every change (taglib-pmhp review). The empty-array removal
      // (qyw2/nc5) is the map's own rule: `{ COMPILATION: [] }` removes the
      // key with no empty-string carrier (setProperty(key, "") leaves one).
      if (update.properties !== undefined) {
        for (const [key, values] of Object.entries(update.properties)) {
          const identity = componentIdentity(key);
          if (identity !== undefined) {
            for (const existing of tagKeys) {
              if (componentIdentity(existing) === identity) {
                delete merged[existing];
                tagKeys.delete(existing);
              }
            }
          }
          merged[key] = values;
        }
      }
      audioFile.setProperties(merged);
    }),
  );
}

/**
 * Open, mutate, and save multiple files with configurable concurrency.
 *
 * Mutator-callback variant of {@link writeTagsBatch}: the callback receives
 * the open {@link AudioFile} (Full-API style) plus the `path` it was opened
 * from — the pair is a per-invocation contract, so precomputed per-path
 * plans can be looked up without relying on invocation order (taglib-pmhp
 * review). A one-argument mutator keeps working. Changes are saved per file;
 * same {@link BatchOptions} contract and save semantics.
 *
 * @param files - File paths on disk, updated in place.
 * @param mutator - Called once per file with the open audio file and its
 *   path; changes are saved automatically.
 * @param options - Batch processing options (concurrency, error handling,
 *   progress, abort).
 * @returns A `BatchItem` per file in input order plus total duration in ms.
 * @throws If `continueOnError` is `false` and any file fails to process.
 */
export async function editTagsBatch(
  files: string[],
  mutator: (audioFile: AudioFile, path: string) => void,
  options: BatchOptions = {},
): Promise<BatchResult<void>> {
  return executeWriteBatch(files, options, (path) =>
    withAudioFileSaveToFile(path, (audioFile) => mutator(audioFile, path)),
  );
}
