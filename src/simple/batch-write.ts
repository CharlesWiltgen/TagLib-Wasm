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
import { inGroups } from "../utils/groups.ts";
import {
  captureDestinationExpectation,
  type PublishExpectation,
} from "../utils/publish.ts";
import {
  createEditQueue,
  type FileEdit,
  noteEdit,
  type SaveDestination,
} from "../utils/save-destinations.ts";
import { writeTagUpdate } from "../utils/tag-mapping.ts";
import { withAudioFileSaveToFile } from "./with-audio-file.ts";
import { getTagLib } from "./config.ts";
import type { BatchItem, BatchOptions, BatchResult } from "./batch-types.ts";
import { disposable, dispose } from "../utils/dispose.ts";

/** One file to update in a {@link writeTagsBatch} call. */
export interface WriteTagUpdate {
  /** File path on disk; the file is updated in place. */
  path: string;
  /**
   * Partial typed tag fields to merge with the file's existing metadata. An
   * empty object changes nothing, and the file is not written.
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
  /** Noted at invocation. */
  edit: FileEdit;
};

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
  note: (captured: PublishExpectation) => FileEdit,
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
      edit: note(captureDestinationExpectation(binding.bound)),
    };
  } catch (error) {
    return { slot, error: unexpectedError(error, "write") };
  }
}

/** Noting an entry cannot fail as a whole, or those noted before it would hold up others. */
const bindTargets = (
  note: (captured: PublishExpectation) => FileEdit,
  paths: readonly string[],
) => paths.map((path, index) => bindTarget(note, index, path));

/**
 * shared batch-write driver: the read-side executeBatch contract applied to
 * writes (taglib-pmhp). Per-target try/catch with ok/error items, abort between
 * chunks (never mid-save), progress per input slot in completion order, and
 * results in input order. Entries for one file take turns, in input order; with
 * `continueOnError: false`, none starts once another has failed, and the batch rejects when
 * those under way have ended. Each save changes the file where it is, as saveToFile() does.
 */
async function executeWriteBatch<D, E extends Error>(
  targets: readonly (BoundWriteTarget | FailedWriteTarget)[],
  options: BatchOptions,
  writer: (
    target: BoundWriteTarget,
    destination: SaveDestination,
  ) => Promise<D>,
  errorOf: (error: unknown) => TagLibError | E,
): Promise<BatchResult<D, TagLibError | E>> {
  // An abort or a failure leaves entries that never get their turn.
  using _noted = disposable({
    [dispose]() {
      for (const target of targets) {
        if ("edit" in target) target.edit[dispose]();
      }
    },
  });
  const { concurrency, continueOnError = true, onProgress, signal } = options;
  const groups = inGroups(targets, concurrency);
  const total = targets.length;
  if (total === 0) return { items: [], duration: 0 };
  // Mirror executeBatch: initialize BEFORE the loop so a Wasm init failure
  // rejects the batch instead of surfacing as a per-file error item under
  // the default continueOnError.
  await getTagLib();
  const startTime = Date.now();
  const items: BatchItem<D, TagLibError | E>[] = [];
  let processed = 0;
  let stoppedBy: { readonly error: unknown } | undefined;

  for (const group of groups) {
    signal?.throwIfAborted();
    const ended = await Promise.allSettled(
      group.map(async (target) => {
        try {
          if ("error" in target) {
            if (!continueOnError) stoppedBy ??= { error: target.error };
            throw target.error;
          }
          const [destination] = target.edit.destinations;
          const data = await target.edit.inTurn(async () => {
            if (stoppedBy !== undefined) throw stoppedBy.error;
            try {
              return await writer(target, destination);
            } catch (error) {
              if (!continueOnError) stoppedBy ??= { error: errorOf(error) };
              throw error;
            }
          });
          items[target.slot.index] = {
            status: "ok",
            path: target.slot.displayPath,
            data,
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
    // Nothing of the batch is under way any more when the caller learns that it failed.
    if (stoppedBy !== undefined) throw stoppedBy.error;
    for (const entry of ended) {
      if (entry.status === "rejected") throw entry.reason;
    }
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
 * {@link applyTagsToFile}) plus the raw wire-key `properties` entries. Each
 * file is changed where it is, as by {@link AudioFile.saveToFile}.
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
 * store in `data.notStored` and what was left out in `data.leftOut`, plus total duration in ms.
 * @throws If `continueOnError` is `false` and any file fails to process.
 */
export async function writeTagsBatch(
  updates: WriteTagUpdate[],
  options: BatchOptions & PropertyWriteOptions = {},
): Promise<BatchResult<TagWriteResult>> {
  const given = [...updates];
  return executeWriteBatch(
    bindTargets(
      noteEdit,
      given.map(({ path }) => path),
    ),
    options,
    async ({ boundPath, slot }, destination) => {
      let result: TagWriteResult = { notStored: [], leftOut: [] };
      await withAudioFileSaveToFile(
        boundPath,
        (audioFile) => {
          result = writeTagUpdate(audioFile, given[slot.index], options);
        },
        destination,
      );
      return result;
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
 * same {@link BatchOptions} contract.
 *
 * @param files - File paths on disk, updated in place.
 * @param mutator - Called once per file with the open audio file and its
 *   path. It may be async; changes are saved once it has finished.
 * @param options - Batch processing options (concurrency, error handling,
 *   progress, abort).
 * @returns A `BatchItem` per file in input order plus total duration in ms. An
 *   item's `error` is a `TagLibError`, or what the mutator threw.
 * @throws If `continueOnError` is `false` and any file fails to process.
 */
export async function editTagsBatch(
  files: string[],
  mutator: (audioFile: AudioFile, path: string) => unknown,
  options: BatchOptions = {},
): Promise<BatchResult<void, Error>> {
  return executeWriteBatch(
    // The mutator is the caller's code, so these take turns among themselves only.
    bindTargets(createEditQueue(), files),
    options,
    ({ boundPath, slot }, destination) =>
      withAudioFileSaveToFile(
        boundPath,
        (audioFile) => mutator(audioFile, slot.displayPath),
        destination,
      ),
    // What the mutator throws is the caller's own.
    (error) => (error instanceof Error ? error : new Error(String(error))),
  );
}
