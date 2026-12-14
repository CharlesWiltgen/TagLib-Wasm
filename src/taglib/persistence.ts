/**
 * The persistence boundary: the one capability a live handle binds at open.
 *
 * Full handles save their live object directly — no edit journal and no replay.
 * A buffer-backed handle renders its own bytes; a path-backed handle detaches
 * into private bytes, renders, publishes transactionally, then settles to a
 * buffer backing. A partial handle holds only its windows, so its recorded
 * edits are replayed onto a fresh full handle instead. See partial-save.ts.
 */
import type { WasmFileHandle } from "../wasm.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { errorMessage, FileOperationError } from "../errors.ts";
import {
  changedSinceOpenedError,
  type FileIdentity,
  resolveFileIdentity,
  resolveTargetRelation,
  sameFileVersion,
} from "../utils/file.ts";
import { publishFile } from "../utils/publish.ts";
import { savePartial, type PartialSaveContext } from "./partial-save.ts";
import type { RecordedEdit } from "./partial-edits.ts";

/** The real layout of the source when a partial load read its windows. */
export type WindowLayout = {
  headSize: number;
  tailStart: number;
  totalSize: number;
};

/** What a handle can produce on save; never inferred from an empty buffer. */
export type Backing =
  | {
      readonly kind: "full";
      readonly originPath?: string;
      identity?: FileIdentity;
      /** The live FileRef writes through a stream bound to a real path. */
      readonly pathBacked: boolean;
    }
  | {
      readonly kind: "partial";
      /** The original source: the only place the opaque middle can be read. */
      readonly source: string | File | undefined;
      readonly originPath?: string;
      identity?: FileIdentity;
      /** The real layout the stored head+tail image was read from. */
      layout: WindowLayout;
      /** The original image, kept as the partial baseline. */
      head: Uint8Array;
      tail: Uint8Array;
      /** The window sizes the load requested; reused when settling. */
      readonly maxHeaderSize: number;
      readonly maxFooterSize: number;
      /** Mutating calls made on this partial handle, replayed on save. */
      readonly edits: RecordedEdit[];
    };

export interface Persistence {
  /**
   * Save the live object to `target` and return the backing it now describes
   * (a partial save may settle to a different source layout, or to a full
   * image when the rendered metadata no longer fits the windows).
   */
  saveToFile(target: string, options?: SaveOptions): Promise<Backing>;
}

function fullBacking(
  originPath: string | undefined,
  pathBacked: boolean,
): Extract<Backing, { kind: "full" }> {
  const identity = originPath ? resolveFileIdentity(originPath) : undefined;
  return {
    kind: "full",
    pathBacked,
    ...(originPath !== undefined ? { originPath } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

export function createFullBacking(sourcePath: string | undefined): Backing {
  return fullBacking(sourcePath, false);
}

export function createWasiPathBacking(sourcePath: string): Backing {
  return fullBacking(sourcePath, true);
}

/** The full backing a handle describes after a save published its bytes. */
export function createSettledFullBacking(
  originPath: string | undefined,
): Extract<Backing, { kind: "full" }> {
  return fullBacking(originPath, false);
}

export function createPartialBacking(
  source: string | File | undefined,
  originPath: string | undefined,
  layout: WindowLayout,
  head: Uint8Array,
  tail: Uint8Array,
  maxHeaderSize: number,
  maxFooterSize: number,
): Extract<Backing, { kind: "partial" }> {
  const identity = originPath ? resolveFileIdentity(originPath) : undefined;
  return {
    kind: "partial",
    source,
    layout,
    head,
    tail,
    maxHeaderSize,
    maxFooterSize,
    edits: [],
    ...(originPath !== undefined ? { originPath } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

function indeterminateError(
  reason: string,
  target: string,
): FileOperationError {
  return new FileOperationError(
    "write",
    `Cannot determine whether the save destination is the source file: ${reason}. Refusing to guess, because writing the wrong one can leave the live handle describing a replaced file`,
    target,
  );
}

/**
 * Refuse a same-file save when the source changed since it was opened, and
 * refuse an indeterminate destination. Identical on both backends.
 */
export function validateFullSaveTarget(
  backing: Extract<Backing, { kind: "full" }>,
  target: string,
): void {
  const origin = backing.originPath;
  const relation = resolveTargetRelation(origin, backing.identity, target);
  if (relation.relation === "indeterminate") {
    throw indeterminateError(relation.reason, target);
  }
  if (relation.relation === "changed") {
    throw changedSinceOpenedError(origin ?? target);
  }
  // A same-file save (or a path-backed detach, which copies the source stream)
  // must see the exact file version captured at open, not just the same inode.
  const mustVerify = relation.relation === "same" || backing.pathBacked;
  if (mustVerify && origin !== undefined && backing.identity !== undefined) {
    const now = resolveFileIdentity(origin);
    if (now === undefined || !sameFileVersion(backing.identity, now)) {
      throw changedSinceOpenedError(origin);
    }
  }
}

/** Wrap a native detach/save failure as a save-operation file error. */
export function asSaveError(
  error: unknown,
  target: string,
): FileOperationError {
  return new FileOperationError("save", errorMessage(error), target, {
    cause: error,
  });
}

/** Render the live handle's saved bytes, throwing on any failure. */
export function renderLiveSave(
  handle: WasmFileHandle,
  options: SaveOptions | undefined,
  target: string,
): Uint8Array {
  let saved: boolean;
  try {
    saved = handle.save(options);
  } catch (error) {
    handle.invalidate?.();
    throw asSaveError(error, target);
  }
  if (!saved) {
    handle.invalidate?.();
    throw new FileOperationError("save", "Failed to save changes", target);
  }
  let rendered: Uint8Array;
  try {
    rendered = handle.getBuffer();
  } catch (error) {
    throw asSaveError(error, target);
  }
  if (rendered.length === 0) {
    throw new FileOperationError("save", "Save produced no file bytes", target);
  }
  return rendered;
}

/**
 * Save a full handle directly. A buffer-backed handle renders its own live
 * object; a path-backed handle detaches into private bytes first so the source
 * stream is closed before publication and the destination rename never races
 * an open stream (Windows).
 */
async function saveFull(
  handle: () => WasmFileHandle,
  backing: Extract<Backing, { kind: "full" }>,
  target: string,
  options: SaveOptions | undefined,
): Promise<Backing> {
  validateFullSaveTarget(backing, target);
  const h = handle();
  const origin = backing.originPath;
  if (backing.pathBacked) {
    if (origin === undefined) {
      throw new FileOperationError(
        "save",
        "The path-backed handle has no source path",
        target,
      );
    }
    try {
      if (h.detachBacking?.() !== true) {
        throw new Error("The path-backed handle could not be detached");
      }
    } catch (error) {
      throw asSaveError(error, target);
    }
    const rendered = renderLiveSave(h, options, target);
    await publishFile(target, rendered);
    if (h.loadFromBuffer(rendered) !== true) {
      throw new FileOperationError(
        "save",
        "The file was saved, but the live handle could not be reloaded from the rendered bytes",
        target,
      );
    }
    return createSettledFullBacking(origin);
  }
  const rendered = renderLiveSave(h, options, target);
  await publishFile(target, rendered);
  return createSettledFullBacking(origin);
}

export function createPersistence(
  handle: () => WasmFileHandle,
  backing: () => Backing,
  createHandle: (bytes: Uint8Array, partial: boolean) => WasmFileHandle,
): Persistence {
  return {
    async saveToFile(target, options) {
      const current = backing();
      if (current.kind === "partial") {
        const context: PartialSaveContext = {
          handle,
          backing: current,
          target,
          options,
          createHandle,
        };
        return await savePartial(context);
      }
      return await saveFull(handle, current, target, options);
    },
  };
}
