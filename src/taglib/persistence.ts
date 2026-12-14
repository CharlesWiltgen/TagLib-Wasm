/**
 * The persistence boundary: the one capability a live handle binds at open.
 *
 * A save is "save the edited object", never "transfer these edits". For a full
 * handle the object's own bytes are the file: a buffer-backed handle saves and
 * hands its bytes to the destination, a path-backed handle saves in place, and
 * a save-as first detaches the untouched source into private bytes and saves
 * the SAME FileRef into them.
 *
 * A partial handle holds only the source's head and tail. Its save re-reads the
 * complete source, diffs the edited object against the stored original image,
 * and applies that difference to a fresh handle over the complete file; see
 * partial-save.ts.
 */
import type { WasmFileHandle } from "../wasm.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { FileOperationError } from "../errors.ts";
import { writeFileData } from "../utils/write.ts";
import {
  type FileIdentity,
  resolveFileIdentity,
  resolveTargetRelation,
} from "../utils/file.ts";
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
      readonly identity?: FileIdentity;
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
 * Both backends settle after a save: the handle is reparsed from the bytes it
 * just rendered. That is the documented consequence for an intentionally
 * lossy export (for example ID3v2.3): later reads report the normalized
 * on-disk representation, not the pre-save in-memory values.
 */
async function saveFull(
  handle: () => WasmFileHandle,
  backing: Extract<Backing, { kind: "full" }>,
  target: string,
  options: SaveOptions | undefined,
): Promise<void> {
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

  if (backing.pathBacked && !same) {
    // Detach the source's complete bytes into a private stream, then save the
    // same edited object into it. The source is never saved, only read.
    if (h.detachBacking?.() !== true) {
      throw saveError(
        "This build cannot detach a path backing. Rebuild build/taglib-wasi.wasm",
        target,
      );
    }
    if (h.saveDetached?.(options) !== true) {
      throw saveError("Failed to save changes to private bytes", target);
    }
    const bytes = h.getBuffer();
    if (bytes.length === 0) {
      throw saveError("Save produced no file bytes", target);
    }
    await writeFileData(target, bytes);
    return;
  }

  if (!h.save(options)) {
    throw saveError("Failed to save changes", target);
  }
  // A path-backed in-place save already wrote through its stream; every other
  // full backing must publish the bytes it just produced.
  if (backing.pathBacked && same) return;
  const bytes = h.getBuffer();
  if (bytes.length === 0) {
    throw saveError("Save produced no file bytes", target);
  }
  await writeFileData(target, bytes);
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
      await saveFull(handle, current, target, options);
      return current;
    },
  };
}
