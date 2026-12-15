/**
 * Batch write operations (taglib-hjkn split): tag updates and mutator-based
 * edits, sharing one per-file driver.
 */

import type { AudioFile } from "../taglib.ts";
import type { TagInput } from "../types.ts";
import { fromTagLibKey } from "../constants/properties.ts";
import { resolveAbsolutePath } from "../utils/file.ts";
import { TYPED_DATE_INTENT_KEY } from "../taglib/live-property-encoding.ts";
import {
  exactPairProperties,
  hasPairIntent,
  mergeTagUpdatesInto,
} from "../utils/tag-mapping.ts";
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
   * entries here take precedence over `tags` for the same normalized key.
   * Writes are verbatim: unlike the typed `tags` channel (which canonicalizes
   * the legacy YEAR fallback into DATE), a raw `properties` write does not
   * reconcile related keys — exactly like the Full API's `setProperties`.
   */
  properties?: Record<string, string[]>;
}

type WriteEntry = WriteTagUpdate | string;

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
type BoundWriteEntry = {
  readonly displayPath: string;
  readonly boundPath: string;
};

/** Bind every entry's path at the public entry, before the first await. */
function bindWriteEntries(entries: WriteEntry[]): BoundWriteEntry[] {
  return entries.map((entry) => {
    const displayPath = entryPath(entry);
    return {
      displayPath,
      boundPath: resolveAbsolutePath(displayPath),
    };
  });
}

async function executeWriteBatch(
  entries: BoundWriteEntry[],
  options: BatchOptions,
  writer: (entry: BoundWriteEntry) => Promise<void>,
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
      const path = entry.displayPath;
      try {
        await writer(entry);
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
  const bound = bindWriteEntries(updates);
  const byPath = new Map(updates.map((u) => [u.path, u]));
  return executeWriteBatch(bound, options, ({ boundPath, displayPath }) =>
    withAudioFileSaveToFile(boundPath, (audioFile) => {
      const update = byPath.get(displayPath)!;
      const merged =
        update.tags !== undefined
          ? mergeTagUpdatesInto(
              hasPairIntent(update.tags)
                ? exactPairProperties(audioFile, audioFile.properties())
                : {},
              update.tags,
            )
          : {};
      // Raw wire-key entries fold into the same map so one setProperties call
      // carries every change (taglib-pmhp review). The empty-array removal
      // (qyw2/nc5) is the map's own rule: `{ COMPILATION: [] }` removes the
      // key with no empty-string carrier (setProperty(key, "") leaves one).
      if (update.properties !== undefined) {
        for (const [key, values] of Object.entries(update.properties)) {
          merged[fromTagLibKey(key)] = values;
        }
      }
      if (
        update.tags !== undefined &&
        (update.tags.date !== undefined || update.tags.year !== undefined)
      ) {
        merged[TYPED_DATE_INTENT_KEY] = ["1"];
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
  const bound = files.map((path) => ({
    displayPath: path,
    boundPath: resolveAbsolutePath(path),
  }));
  return executeWriteBatch(bound, options, ({ boundPath, displayPath }) =>
    withAudioFileSaveToFile(boundPath, (audioFile) =>
      mutator(audioFile, displayPath),
    ),
  );
}
