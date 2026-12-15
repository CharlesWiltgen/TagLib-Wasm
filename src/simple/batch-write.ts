/**
 * Batch write operations (taglib-hjkn split): tag updates and mutator-based
 * edits, sharing one per-file driver.
 */

import type { AudioFile } from "../taglib.ts";
import type { TagInput } from "../types.ts";
import { fromTagLibKey } from "../constants/properties.ts";
import { bindPathSafely } from "../utils/file.ts";
import {
  captureDestinationExpectation,
  destinationAssociationKey,
  type PublishExpectation,
} from "../utils/publish.ts";
import { normalizeTagInput } from "../utils/tag-mapping.ts";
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
   * Like the Simple API writers, this reaches TagLib through `setProperties`:
   * on MP4, a mapped freeform atom whose projection is empty (for example an
   * Apple-mean binary `BARCODE` item read as `barcode: []`) is erased by the
   * property-map write even when not named; use the Full API's exact-item or
   * scalar writers when it must survive.
   */
  tags?: Partial<TagInput>;
  /**
   * Raw WIRE-key map, merged verbatim — the same shape and rule as the Full
   * API's `setProperties` (taglib-pmhp review): keys outside the typed
   * TagInput surface (barcode, unmodeled TXXX fields) ride here, and an
   * EMPTY ARRAY removes the key (the qyw2/nc5 clearing contract; no
   * empty-string carrier). Applied in the same single save as `tags`;
   * entries here take precedence over `tags` for the same normalized key.
   * Writes are verbatim: both channels name their keys directly (a typed
   * `year`/`date` write targets DATE without removing a legacy raw YEAR field),
   * and neither reconciles related keys — exactly like the Full API's
   * `setProperties`. On MP4 the same destructive property-map behavior as
   * `tags` applies to mapped binary freeform atoms.
   */
  properties?: Record<string, string[]>;
}

/** One input update's result/progress slot. */
type WriteSlot = { readonly index: number; readonly displayPath: string };

/** One bound publication target: all duplicate updates for the same resolved
 * path share its single open/save, and for tag updates the last entry wins.
 */
type BoundWriteTarget = {
  boundPath: string;
  slots: WriteSlot[];
  /** Destination generation (or absence) captured at invocation. */
  expectation: PublishExpectation;
};

type TagUpdateTarget = BoundWriteTarget & { update: WriteTagUpdate };

/** A path binding that failed before any await; carried as a per-input error. */
type FailedWriteTarget = {
  readonly slots: readonly WriteSlot[];
  readonly error: Error;
};

/**
 * Bind each update's path synchronously and coalesce identical resolved
 * targets. A binding failure becomes a failed target with its original slot;
 * it is never re-resolved after the first await.
 */
function bindWriteTargets(
  updates: WriteTagUpdate[],
): (TagUpdateTarget | FailedWriteTarget)[] {
  const targets = new Map<string, TagUpdateTarget>();
  const ordered: (TagUpdateTarget | FailedWriteTarget)[] = [];
  for (const [index, update] of updates.entries()) {
    const slot = { index, displayPath: update.path };
    const binding = bindPathSafely(update.path);
    if ("error" in binding) {
      ordered.push({ slots: [slot], error: binding.error });
      continue;
    }
    let expectation: PublishExpectation;
    try {
      expectation = captureDestinationExpectation(binding.bound);
    } catch (error) {
      ordered.push({
        slots: [slot],
        error: error instanceof Error ? error : new Error(String(error)),
      });
      continue;
    }
    // Same destination equivalence as queued saves: hard-linked write-through
    // destinations share one inode; otherwise the canonical target (resolved
    // parent + leaf for an absent destination) names the file.
    const key =
      destinationAssociationKey(expectation) ?? `spelling:${binding.bound}`;
    const existing = targets.get(key);
    if (existing === undefined) {
      const target: TagUpdateTarget = {
        boundPath: binding.bound,
        slots: [slot],
        expectation,
        update,
      };
      targets.set(key, target);
      ordered.push(target);
    } else {
      existing.slots.push(slot);
      existing.update = update;
    }
  }
  return ordered;
}

function bindEditTargets(
  files: string[],
): (BoundWriteTarget | FailedWriteTarget)[] {
  return files.map((displayPath, index) => {
    const slot = { index, displayPath };
    const binding = bindPathSafely(displayPath);
    if ("error" in binding) return { slots: [slot], error: binding.error };
    try {
      return {
        boundPath: binding.bound,
        slots: [slot],
        expectation: captureDestinationExpectation(binding.bound),
      };
    } catch (error) {
      return {
        slots: [slot],
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  });
}

/**
 * shared batch-write driver: the read-side executeBatch contract applied to
 * writes (taglib-pmhp). Per-target try/catch with ok/error items, abort between
 * chunks (never mid-save), progress per input slot in completion order, and
 * results in input order. Saves publish atomically except a hard-linked
 * destination, which is rewritten in place through its verified inode and can
 * expose partial bytes if the write fails partway through.
 */
async function executeWriteBatch<T extends BoundWriteTarget>(
  targets: readonly (T | FailedWriteTarget)[],
  options: BatchOptions,
  writer: (target: T) => Promise<void>,
): Promise<BatchResult<void>> {
  const total = targets.reduce((sum, target) => sum + target.slots.length, 0);
  if (total === 0) return { items: [], duration: 0 };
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

  for (let i = 0; i < targets.length; i += concurrency) {
    signal?.throwIfAborted();
    const chunk = targets.slice(i, i + concurrency);
    await Promise.all(
      chunk.map(async (target) => {
        try {
          if ("error" in target) throw target.error;
          await writer(target);
          for (const slot of target.slots) {
            items[slot.index] = {
              status: "ok",
              path: slot.displayPath,
              data: undefined,
            };
          }
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          for (const slot of target.slots) {
            items[slot.index] = {
              status: "error",
              path: slot.displayPath,
              error: err,
            };
          }
          if (!continueOnError) throw err;
        }
        for (const slot of target.slots) {
          processed++;
          onProgress?.(processed, total, slot.displayPath);
        }
      }),
    );
  }
  return { items, duration: Date.now() - startTime };
}

/**
 * Apply tag updates to multiple files with configurable concurrency.
 *
 * The batch write counterpart to {@link readTagsBatch}: same
 * {@link BatchOptions} contract (concurrency, continueOnError, onProgress,
 * signal). Each file is updated in ONE save via a single `setProperties`
 * fold: the normalized typed `tags` input (the same semantics as
 * {@link applyTagsToFile}) plus the raw wire-key `properties` entries. Saves
 * publish atomically except a hard-linked destination, which is rewritten in
 * place through its verified inode and can expose partial bytes on failure.
 *
 * On MP4, the property-map fold erases any mapped freeform atom whose
 * projection is empty (for example an Apple-mean binary `BARCODE` item read as
 * `barcode: []`) even when the update does not name it; use the Full API's
 * exact-item or scalar writers when it must survive. `setDate()`, positive
 * `setTrack(number, total)`, and `setLyrics()` are PropertyMap-backed and share
 * that erasure.
 *
 * @param updates - Per-file tag updates; a path may appear more than once
 *   (the last update for a path wins). Identical resolved targets share one
 *   save while results and progress still cover every input update.
 * @param options - Batch processing options (concurrency, error handling,
 * progress, abort).
 * @returns A `BatchItem` per update in input order plus total duration in ms.
 * @throws If `continueOnError` is `false` and any file fails to process.
 */
export async function writeTagsBatch(
  updates: WriteTagUpdate[],
  options: BatchOptions = {},
): Promise<BatchResult<void>> {
  const targets = bindWriteTargets(updates);
  return executeWriteBatch(
    targets,
    options,
    ({ boundPath, update, expectation }) =>
      withAudioFileSaveToFile(
        boundPath,
        (audioFile) => {
          const merged: Record<string, string[]> = {};
          const setMerged = (key: string, values: string[]) => {
            Object.defineProperty(merged, key, {
              value: values,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          };
          if (update.tags !== undefined) {
            for (const [key, values] of Object.entries(
              normalizeTagInput(update.tags),
            )) {
              if (values !== undefined) setMerged(key, values);
            }
          }
          // Raw wire-key entries fold into the same map so one setProperties call
          // carries every change. An empty array removes the key.
          if (update.properties !== undefined) {
            for (const [key, values] of Object.entries(update.properties)) {
              setMerged(fromTagLibKey(key), values);
            }
          }
          audioFile.setProperties(merged);
        },
        expectation,
      ),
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
 * same {@link BatchOptions} contract and save semantics (atomic publication
 * except a hard-linked destination, written through its inode in place).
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
  return executeWriteBatch(bindEditTargets(files), options, (target) =>
    withAudioFileSaveToFile(
      target.boundPath,
      (audioFile) => mutator(audioFile, target.slots[0].displayPath),
      target.expectation,
    ),
  );
}
