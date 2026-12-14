/**
 * The persistence boundary: the one capability a live handle binds at open.
 *
 * A save replays the caller's own edits onto a fresh TagLib handle opened over
 * the full source, lets TagLib render it, and publishes the rendered bytes.
 * Full and partial handles share that path; only how the source bytes are
 * read differs (a buffer handle still holds them untouched; a path or partial
 * handle re-reads its source). See partial-save.ts.
 */
import type { WasmFileHandle } from "../wasm.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { FileOperationError } from "../errors.ts";
import { writeFileData } from "../utils/write.ts";
import {
  type FileIdentity,
  readFileData,
  resolveFileIdentity,
  resolveTargetRelation,
} from "../utils/file.ts";
import {
  publishInPlace,
  renderReplay,
  savePartial,
  type PartialSaveContext,
} from "./partial-save.ts";
import type { RecordedEdit } from "./partial-edits.ts";
import { sourceReadError } from "./open-handle.ts";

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
      /** Mutating calls made on this handle, replayed on save. */
      readonly edits: RecordedEdit[];
    }
  | {
      readonly kind: "partial";
      /** The original source: the only place the opaque middle can be read. */
      readonly source: string | File | undefined;
      readonly originPath?: string;
      identity?: FileIdentity;
      /** The real layout the stored head+tail image was read from. */
      layout: WindowLayout;
      /** The original image, kept as the diff baseline. */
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

function fullBacking(originPath: string | undefined, pathBacked: boolean) {
  const identity = originPath ? resolveFileIdentity(originPath) : undefined;
  return {
    kind: "full" as const,
    pathBacked,
    edits: [] as RecordedEdit[],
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

function saveError(message: string, path: string): FileOperationError {
  return new FileOperationError("save", message, path);
}

/**
 * Save the recorded edits: a fresh TagLib handle parses the source, the edits
 * the caller made are replayed through TagLib's setters, TagLib renders the
 * result, and the handle settles on those bytes. Every backend and every
 * destination share this path; a path destination that is the source is
 * replaced atomically (or written in place when it has hard links).
 */
async function saveFull(
  handle: () => WasmFileHandle,
  backing: Extract<Backing, { kind: "full" }>,
  target: string,
  options: SaveOptions | undefined,
  createHandle: (bytes: Uint8Array, partial: boolean) => WasmFileHandle,
): Promise<Backing> {
  const relation = resolveTargetRelation(
    backing.originPath,
    backing.identity,
    target,
  );
  if (relation.relation === "indeterminate") {
    throw new FileOperationError(
      "write",
      `Cannot determine whether the save destination is the source file: ${relation.reason}. Refusing to guess, because writing the wrong one can leave the live handle describing a replaced file`,
      target,
    );
  }
  const same = relation.relation === "same";
  const h = handle();

  // The baseline the replay reads: the source bytes the handle was opened
  // over. A path-backed handle reads its path; a buffer handle still holds
  // the untouched stream bytes (edits live in TagLib's in-memory objects).
  let fullBytes: Uint8Array;
  if (backing.pathBacked) {
    if (backing.originPath === undefined) {
      throw saveError("The path-backed handle has no source path", target);
    }
    try {
      fullBytes = await readFileData(backing.originPath);
    } catch (error) {
      throw sourceReadError(target, error);
    }
  } else {
    fullBytes = h.getBuffer();
    if (fullBytes.length === 0) {
      throw saveError("The handle holds no file bytes", target);
    }
  }

  const rendered = renderReplay(
    backing.edits,
    createHandle,
    fullBytes,
    options,
    target,
  );

  // Settle the handle onto the rendered bytes before publishing. For a
  // path-backed handle that releases the native FileStream: on Windows an
  // open destination blocks the rename.
  if (h.loadFromBuffer(rendered) !== true) {
    throw saveError(
      "The file was saved, but the live handle could not be reloaded from the rendered bytes",
      target,
    );
  }

  if (same && backing.originPath !== undefined) {
    const nlink = relation.identity?.nlink ?? backing.identity?.nlink ?? 1;
    if (nlink > 1) {
      // An atomic rename would split the hard links; write through the inode.
      await writeFileData(backing.originPath, rendered);
    } else {
      await publishInPlace(backing.originPath, rendered);
    }
  } else {
    await writeFileData(target, rendered);
  }

  backing.edits.length = 0;
  const origin = backing.originPath;
  const identity =
    origin !== undefined ? resolveFileIdentity(origin) : undefined;
  return {
    kind: "full",
    pathBacked: false,
    edits: backing.edits,
    ...(origin !== undefined ? { originPath: origin } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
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
      return await saveFull(handle, current, target, options, createHandle);
    },
  };
}
