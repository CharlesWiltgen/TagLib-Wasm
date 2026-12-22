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
import { isTagLibError, taglibError } from "../errors/base.ts";
import { fileChanged, fileError } from "../errors/file-error.ts";
import { savedButUnusable } from "../errors/save-error.ts";
import {
  resolveFileIdentity,
  resolveTargetRelation,
  type TargetRelation,
} from "../utils/file.ts";
import { sameFileVersion, type FileIdentity } from "../utils/file-identity.ts";
import { commitBytesSync, publicationExpectation } from "../utils/publish.ts";
import type { SaveDestination } from "../utils/save-destinations.ts";
import { savePartial, type PartialSaveContext } from "./partial-save.ts";
import type { RecordedEdit } from "./partial-edits.ts";

/** The real layout of the source when a partial load read its windows. */
export type WindowLayout = {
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
      /** The real layout the header/footer windows were read from. */
      layout: WindowLayout;
      /** The window sizes the load requested; reused when settling. */
      readonly maxHeaderSize: number;
      readonly maxFooterSize: number;
      /** Mutating calls made on this partial handle, replayed on save. */
      readonly edits: RecordedEdit[];
    };

/** A completed save: the settled backing and the destination identity committed. */
export type SaveOutcome = {
  readonly backing: Backing;
  readonly committedIdentity: FileIdentity;
};

export interface Persistence {
  /**
   * Save the live object to `target` and return the settled backing plus the
   * destination generation just committed (a partial save may settle to a
   * different source layout, or to a full image when the rendered metadata no
   * longer fits the windows).
   */
  saveToFile(
    target: string,
    options?: SaveOptions,
    destination?: SaveDestination,
  ): Promise<SaveOutcome>;
}

function fullBacking(
  originPath: string | undefined,
  pathBacked: boolean,
  identity?: FileIdentity,
): Extract<Backing, { kind: "full" }> {
  return {
    kind: "full",
    pathBacked,
    ...(originPath !== undefined ? { originPath } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

export function createFullBacking(
  sourcePath: string | undefined,
  identity?: FileIdentity,
): Backing {
  return fullBacking(sourcePath, false, identity);
}

export function createWasiPathBacking(
  sourcePath: string,
  identity?: FileIdentity,
): Backing {
  return fullBacking(sourcePath, true, identity);
}

/**
 * The full backing a handle describes after a save published its bytes. The
 * identity is the caller's: an in-place save refreshes it to the version it
 * just wrote, while a save-as keeps the generation captured at open so a
 * later `save()` to a source replaced in the meantime still rejects.
 */
export function createSettledFullBacking(
  originPath: string | undefined,
  identity?: FileIdentity,
): Extract<Backing, { kind: "full" }> {
  return {
    kind: "full",
    pathBacked: false,
    ...(originPath !== undefined ? { originPath } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

export function createPartialBacking(
  source: string | File | undefined,
  originPath: string | undefined,
  layout: WindowLayout,
  maxHeaderSize: number,
  maxFooterSize: number,
  identity?: FileIdentity,
): Extract<Backing, { kind: "partial" }> {
  return {
    kind: "partial",
    source,
    layout,
    maxHeaderSize,
    maxFooterSize,
    edits: [],
    ...(originPath !== undefined ? { originPath } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

const changedSinceOpened = (path: string) =>
  fileChanged(path, "It changed since it was opened", "save");

/**
 * Refuse a save when a path-backed source changed since it was opened: the
 * open stream is bound to an inode, so its bytes cannot be trusted against the
 * open-time parse even for a save-as. Buffer-backed save-as handles do not
 * read the source and keep their open-time version as the generation.
 */
function assertSourceUnchanged(
  backing: Extract<Backing, { kind: "full" }>,
): void {
  const origin = backing.originPath;
  if (origin === undefined || backing.identity === undefined) return;
  const now = resolveFileIdentity(origin);
  if (now === undefined || !sameFileVersion(backing.identity, now)) {
    throw changedSinceOpened(origin);
  }
}

/**
 * Refuse a same-file save when the source changed since it was opened, and
 * refuse an indeterminate destination. Identical on both backends.
 */
export function validateFullSaveTarget(
  backing: Extract<Backing, { kind: "full" }>,
  target: string,
): TargetRelation {
  const origin = backing.originPath;
  const relation = resolveTargetRelation(origin, backing.identity, target);
  if (relation.relation === "indeterminate") {
    throw relation.error;
  }
  if (relation.relation === "changed") {
    throw changedSinceOpened(origin ?? target);
  }
  // A same-file save must see the exact file version captured at open, not
  // just the same inode. A path-backed save-as reads the source stream during
  // detach, so it must see that same generation too; a buffer-backed save-as
  // keeps its open-time identity without reading the source.
  if (
    (relation.relation === "same" || backing.pathBacked) &&
    origin !== undefined &&
    backing.identity !== undefined
  ) {
    assertSourceUnchanged(backing);
  }
  return relation;
}

/**
 * Detach a path-backed handle into private bytes, then re-check that the
 * source still has its open-time generation (a rewrite racing the copy would
 * otherwise pair old metadata with externally replaced audio).
 */
export function detachPathBackedSource(
  backing: Extract<Backing, { kind: "full" }>,
  handle: WasmFileHandle,
  target: string,
): void {
  try {
    if (handle.detachBacking?.() !== true) {
      throw taglibError(
        "INTERNAL",
        "The open file could not be copied into memory",
        {},
        { operation: "save" },
      );
    }
  } catch (cause) {
    throw fileError(cause, { operation: "save", path: target });
  }
  try {
    assertSourceUnchanged(backing);
  } catch (error) {
    handle.invalidate?.();
    throw error;
  }
}

/** Whether `options` ask for a change of their own. Only MPEG files have them. */
function asksForChange(
  handle: WasmFileHandle,
  options: SaveOptions | undefined,
): boolean {
  return (
    ["MP3", "AAC"].includes(handle.getFormat()) &&
    (options?.id3v2Version !== undefined ||
      options?.id3v1 === "write" ||
      options?.id3v1 === "remove")
  );
}

/**
 * Save into the bytes in memory. A handle without an edit keeps its bytes: a save writes
 * only what was asked for (owner decision, 2026-12-19). A refused save leaves the handle
 * valid. After any other failure part of the file may be written, so the handle is not.
 */
export function saveInMemory(
  handle: WasmFileHandle,
  options: SaveOptions | undefined,
  target?: string,
): void {
  try {
    if (!handle.isEdited() && !asksForChange(handle, options)) return;
    handle.save(options);
    if (handle.getBufferSize() > 0) return;
    throw taglibError("SAVE_FAILED", "It left an empty file", {});
  } catch (cause) {
    if (!isTagLibError(cause, "SAVE_REFUSED")) handle.invalidate?.();
    throw fileError(cause, { operation: "save", path: target });
  }
}

/** Save into the bytes in memory, and return them. */
export function renderSave(
  handle: WasmFileHandle,
  options: SaveOptions | undefined,
  target: string,
): Uint8Array {
  saveInMemory(handle, options, target);
  try {
    return handle.getBuffer();
  } catch (cause) {
    handle.invalidate?.();
    throw fileError(cause, { operation: "save", path: target });
  }
}

/**
 * The one synchronous full-save coordinator shared by save() and saveToFile():
 * validate, detach (path-backed), render, publish transactionally, adopt the
 * detached backing, and return the settled backing.
 */
export function commitFullSave(
  h: WasmFileHandle,
  backing: Extract<Backing, { kind: "full" }>,
  target: string,
  options: SaveOptions | undefined,
  destination?: SaveDestination,
): SaveOutcome {
  const relation = validateFullSaveTarget(backing, target);
  const inPlace = relation.relation === "same";
  const expectation =
    destination?.expectation() ??
    publicationExpectation(relation, backing.identity, target);
  if (backing.pathBacked) detachPathBackedSource(backing, h, target);
  const rendered = renderSave(h, options, target);
  let committed: FileIdentity;
  try {
    committed = commitBytesSync(target, rendered, expectation);
    destination?.committed(committed);
    if (backing.pathBacked && h.adoptDetachedBacking?.() !== true) {
      throw savedButUnusable(
        "the open file could not go on from what was saved",
        target,
      );
    }
  } catch (error) {
    h.invalidate?.();
    throw error;
  }
  const identity = inPlace ? committed : backing.identity;
  return {
    backing: createSettledFullBacking(backing.originPath, identity),
    committedIdentity: committed,
  };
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
  destination?: SaveDestination,
): Promise<SaveOutcome> {
  return commitFullSave(handle(), backing, target, options, destination);
}

/** Refuse every save once a failed save settled the live handle invalid. */
export function assertSavableHandle(
  handle: WasmFileHandle,
  target?: string,
): void {
  if (handle.isValid()) return;
  throw taglibError(
    "HANDLE_INVALIDATED",
    "An earlier save failed",
    {},
    { operation: "save", path: target },
  );
}

export function createPersistence(
  handle: () => WasmFileHandle,
  backing: () => Backing,
  createHandle: (bytes: Uint8Array) => WasmFileHandle,
): Persistence {
  return {
    async saveToFile(target, options, destination) {
      assertSavableHandle(handle(), target);
      const current = backing();
      if (current.kind === "partial") {
        const context: PartialSaveContext = {
          handle,
          backing: current,
          target,
          options,
          createHandle,
          ...(destination !== undefined ? { destination } : {}),
        };
        return await savePartial(context);
      }
      return await saveFull(handle, current, target, options, destination);
    },
  };
}
