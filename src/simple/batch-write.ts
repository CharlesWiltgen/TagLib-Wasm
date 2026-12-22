/**
 * Batch write operations (taglib-hjkn split): tag updates and mutator-based
 * edits, sharing one per-file driver.
 */

import type { AudioFile } from "../taglib.ts";
import type {
  PropertyWriteOptions,
  TagInput,
  TagWriteResult,
} from "../types.ts";
import type { TagLibError } from "../errors/base.ts";
import { unexpectedError } from "../errors/unexpected-error.ts";
import { bindPathSafely } from "../utils/file.ts";
import type { FileIdentity } from "../utils/file-identity.ts";
import {
  captureDestinationExpectation,
  type PublishExpectation,
} from "../utils/publish.ts";
import {
  createSaveDestinations,
  type SaveDestination,
} from "../utils/save-destinations.ts";
import { writeTagUpdate } from "../utils/tag-mapping.ts";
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
   * Like the Simple API writers, this is a property edit (`setProperties`):
   * only the named fields change. On MP4 a typed or binary freeform atom (an
   * Apple-mean integer `BARCODE`) survives it.
   */
  tags?: Partial<TagInput>;
  /**
   * Raw WIRE-key map, merged verbatim — the same shape and rule as the Full
   * API's `setProperties` (taglib-pmhp review): keys outside the typed
   * TagInput surface (barcode, unmodeled TXXX fields) ride here, and an
   * EMPTY ARRAY removes the key (the qyw2/nc5 clearing contract; no
   * empty-string carrier). Applied in the same single save as `tags`;
   * entries here take precedence over `tags` for the same normalized key.
   * Both channels are property edits, like the Full API's `setProperties`:
   * a typed `year`/`date` or track write also removes the legacy YEAR /
   * TRACKNUM copy, and track/disc totals pair with their number
   * (src/capi/taglib_pair_totals.h).
   */
  properties?: Record<string, string[]>;
}

/** One input update's result/progress slot. */
type WriteSlot = { readonly index: number; readonly displayPath: string };

/** One bound publication target. Each entry has its own open, edit and save. */
type BoundWriteTarget = {
  boundPath: string;
  slot: WriteSlot;
  /** The destination, noted at invocation. */
  destination: SaveDestination;
};

type TagUpdateTarget = BoundWriteTarget & { update: WriteTagUpdate };

/** A path binding that failed before any await; carried as a per-input error. */
type FailedWriteTarget = {
  readonly slot: WriteSlot;
  readonly error: TagLibError;
};

/**
 * Bind one input's path synchronously (never re-resolved after the first
 * await) and capture its destination generation or absence.
 */
function bindTarget(
  destinationOf: (captured: PublishExpectation) => SaveDestination,
  index: number,
  displayPath: string,
): BoundWriteTarget | FailedWriteTarget {
  const slot = { index, displayPath };
  const binding = bindPathSafely(displayPath);
  if ("error" in binding) return { slot, error: binding.error };
  try {
    return {
      boundPath: binding.bound,
      slot,
      destination: destinationOf(captureDestinationExpectation(binding.bound)),
    };
  } catch (error) {
    return { slot, error: unexpectedError(error, "write") };
  }
}

function bindWriteTargets(
  updates: WriteTagUpdate[],
): (TagUpdateTarget | FailedWriteTarget)[] {
  const destinationOf = createSaveDestinations();
  return updates.map((update, index) => {
    const target = bindTarget(destinationOf, index, update.path);
    return "error" in target ? target : { ...target, update };
  });
}

function bindEditTargets(
  files: string[],
): (BoundWriteTarget | FailedWriteTarget)[] {
  const destinationOf = createSaveDestinations();
  return files.map((displayPath, index) =>
    bindTarget(destinationOf, index, displayPath),
  );
}

/** Runs `run` for all targets at once, but those of one file one after another. */
function inOrderPerFile<T extends BoundWriteTarget | FailedWriteTarget>(
  targets: readonly T[],
  run: (target: T) => Promise<void>,
): Promise<void>[] {
  const last = new Map<string, Promise<void>>();
  return targets.map((target) => {
    const key = "error" in target ? undefined : target.destination.key;
    if (key === undefined) return run(target);
    const current = last.get(key)?.then(() => run(target)) ?? run(target);
    last.set(key, current);
    return current;
  });
}

/**
 * shared batch-write driver: the read-side executeBatch contract applied to
 * writes (taglib-pmhp). Per-target try/catch with ok/error items, abort between
 * chunks (never mid-save), progress per input slot in completion order, and
 * results in input order. Entries for one file run one after another, in input
 * order; with `continueOnError: false`, those behind a failed one do not run. Saves publish atomically except a hard-linked
 * destination, which is rewritten in place through its verified inode and can
 * expose partial bytes if the write fails partway through.
 */
async function executeWriteBatch<
  T extends BoundWriteTarget,
  D,
  E extends Error,
>(
  targets: readonly (T | FailedWriteTarget)[],
  options: BatchOptions,
  writer: (
    target: T,
    expectation: PublishExpectation,
  ) => Promise<{ identity: FileIdentity; data: D }>,
  errorOf: (error: unknown) => TagLibError | E,
): Promise<BatchResult<D, TagLibError | E>> {
  const total = targets.length;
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
  const items: BatchItem<D, TagLibError | E>[] = [];
  let processed = 0;

  for (let i = 0; i < targets.length; i += concurrency) {
    signal?.throwIfAborted();
    const chunk = targets.slice(i, i + concurrency);
    await Promise.all(
      inOrderPerFile(chunk, async (target) => {
        try {
          if ("error" in target) throw target.error;
          const { destination } = target;
          const written = await writer(target, destination.expectation());
          destination.committed(written.identity);
          items[target.slot.index] = {
            status: "ok",
            path: target.slot.displayPath,
            data: written.data,
          };
        } catch (error) {
          const err = errorOf(error);
          items[target.slot.index] = {
            status: "error",
            path: target.slot.displayPath,
            error: err,
          };
          if (!continueOnError) throw err;
        }
        processed++;
        onProgress?.(processed, total, target.slot.displayPath);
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
 * Each update is a property edit: only the fields it names change, and on MP4
 * a typed or binary freeform atom (an Apple-mean integer `BARCODE`) survives
 * it.
 *
 * @param updates - Per-file tag updates. Entries for the same file, however it
 *   is spelled, apply in input order, each on top of the one before.
 * @param options - Batch processing options (concurrency, error handling,
 * progress, abort), and `strict`: a file that cannot store a field is left as
 * it is and becomes that file's error, `PROPERTY_NOT_STORED`.
 * @returns A `BatchItem` per update in input order, with what that file cannot
 * store in `data.notStored`, plus total duration in ms.
 * @throws If `continueOnError` is `false` and any file fails to process.
 */
export async function writeTagsBatch(
  updates: WriteTagUpdate[],
  options: BatchOptions & PropertyWriteOptions = {},
): Promise<BatchResult<TagWriteResult>> {
  return executeWriteBatch(
    bindWriteTargets(updates),
    options,
    async ({ boundPath, update }, expectation) => {
      let notStored: string[] = [];
      const identity = await withAudioFileSaveToFile(
        boundPath,
        (audioFile) => {
          notStored = writeTagUpdate(audioFile, update, options);
        },
        expectation,
      );
      return { identity, data: { notStored } };
    },
    (error): TagLibError => unexpectedError(error, "write"),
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
 * @returns A `BatchItem` per file in input order plus total duration in ms. An
 *   item's `error` is a `TagLibError`, or what the mutator threw.
 * @throws If `continueOnError` is `false` and any file fails to process.
 */
export async function editTagsBatch(
  files: string[],
  mutator: (audioFile: AudioFile, path: string) => void,
  options: BatchOptions = {},
): Promise<BatchResult<void, Error>> {
  return executeWriteBatch(
    bindEditTargets(files),
    options,
    async (target, expectation) => ({
      identity: await withAudioFileSaveToFile(
        target.boundPath,
        (audioFile) => mutator(audioFile, target.slot.displayPath),
        expectation,
      ),
      data: undefined,
    }),
    // What the mutator throws is the caller's own.
    (error) => (error instanceof Error ? error : new Error(String(error))),
  );
}
