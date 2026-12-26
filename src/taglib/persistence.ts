/**
 * The persistence boundary: the one capability a live handle binds at open.
 *
 * Full handles save their live object directly — no edit journal and no replay.
 * A buffer-backed handle renders its own bytes; a path-backed handle reads its
 * file where it is, and holds what a save renders in memory until that is
 * written into the file. A partial handle holds only its windows, so its recorded
 * edits are replayed onto a fresh full handle instead. See partial-save.ts.
 */
import type { WasmFileHandle } from "../wasm.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { isTagLibError, taglibError } from "../errors/base.ts";
import {
  fileChanged,
  fileError,
  identityUnavailable,
} from "../errors/file-error.ts";
import { savedButUnusable } from "../errors/save-error.ts";
import { isSameFile } from "../utils/file.ts";
import { type FileIdentity, sameFileVersion } from "../utils/file-identity.ts";
import {
  bytesContent,
  captureDestinationExpectation,
  commitContent,
  contentBytes,
  type FileContent,
  type SaveTarget,
  wholeContent,
} from "../utils/publish.ts";
import type { SaveDestination } from "../utils/save-destinations.ts";
import {
  type PartialSaveContext,
  readSource,
  savePartial,
} from "./partial-save.ts";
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
      /**
       * For a handle that reads its file where it is: which version the file that it has
       * open is now. The path can lead to another one by then, or to none.
       */
      readonly currentIdentity?: () => FileIdentity | undefined;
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

type FullBacking = Extract<Backing, { kind: "full" }>;

export interface Persistence {
  /**
   * Save the live object to `target` and return the settled backing (a partial save may
   * settle to a different source layout, or to a full image when the rendered metadata no
   * longer fits the windows).
   */
  saveToFile(
    target: string,
    options?: SaveOptions,
    destination?: SaveDestination,
  ): Promise<Backing>;
}

export function createFullBacking(
  sourcePath: string | undefined,
  identity?: FileIdentity,
): FullBacking {
  return {
    kind: "full",
    ...(sourcePath !== undefined ? { originPath: sourcePath } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

export function createWasiPathBacking(
  sourcePath: string,
  currentIdentity: () => FileIdentity | undefined,
  identity?: FileIdentity,
): Backing {
  return { ...createFullBacking(sourcePath, identity), currentIdentity };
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

/** A file that is read where it is must be the version that was opened, or last saved. */
function assertUnchanged(backing: FullBacking): void {
  const { originPath, identity, currentIdentity } = backing;
  if (originPath === undefined || currentIdentity === undefined) return;
  if (identity === undefined) throw identityUnavailable(originPath, "read");
  if (sameFileVersion(identity, currentIdentity())) return;
  throw fileChanged(originPath, "It changed before it was read", "read");
}

/**
 * The bytes of a file opened by path, as they were at the last save. The file is read
 * where it is, so it must be the version that was opened, also after the read.
 */
export function readPathContent(
  backing: FullBacking,
  content: FileContent,
): Uint8Array<ArrayBuffer> {
  assertUnchanged(backing);
  const bytes = contentBytes(content);
  assertUnchanged(backing);
  return bytes;
}

/** The first bytes of the open file, as many as it has up to `size`. */
export function startOfFile(
  handle: WasmFileHandle,
  backing: Backing,
  size: number,
): Uint8Array<ArrayBuffer> {
  const content = handle.pathContent?.();
  if (content === undefined || backing.kind === "partial") {
    return handle.getBuffer();
  }
  return readPathContent(backing, {
    ...content,
    size: Math.min(size, content.size),
  });
}

/** All of an open file that is not only there in part, as it was at the last save. */
export function fullFile(
  handle: WasmFileHandle,
  backing: FullBacking,
): Uint8Array<ArrayBuffer> {
  const content = handle.pathContent?.();
  return content === undefined
    ? handle.getBuffer()
    : readPathContent(backing, content);
}

/** All of the open file, which is read again where it was opened in part. */
export async function wholeFile(
  handle: WasmFileHandle,
  backing: Backing,
): Promise<Uint8Array> {
  if (backing.kind === "full") return fullFile(handle, backing);
  // What a file opened in part has in memory is no file.
  const bytes = await readSource(backing, "read");
  if (bytes !== undefined) return bytes;
  throw taglibError(
    "INTERNAL",
    "This handle has neither the whole file nor a source to read it from",
    {},
  );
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
 * valid. After any other failure those bytes may be half changed, so the handle is not,
 * and the code is none of the category "file", which says that the edits are kept.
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
    const context = { operation: "save", path: target };
    const error = fileError(cause, context);
    if (isTagLibError(error, "SAVE_REFUSED")) throw error;
    handle.invalidate?.();
    if (error.category !== "file") throw error;
    throw taglibError(
      "SAVE_FAILED",
      "Its new content could not be made, and nothing was written",
      {},
      { ...context, cause },
    );
  }
}

function savedBytes(
  handle: WasmFileHandle,
  target: string,
): Uint8Array<ArrayBuffer> {
  try {
    return handle.getBuffer();
  } catch (cause) {
    throw fileError(cause, { operation: "save", path: target });
  }
}

/** Save into the bytes in memory, and return them. */
export function renderSave(
  handle: WasmFileHandle,
  options: SaveOptions | undefined,
  target: string,
): Uint8Array<ArrayBuffer> {
  saveInMemory(handle, options, target);
  return savedBytes(handle, target);
}

/**
 * Render a save, and give what it writes to its target. A handle opened by path reads its
 * file while that is written, and only there it can leave in place what has not changed.
 */
function renderContent(
  handle: WasmFileHandle,
  backing: FullBacking,
  options: SaveOptions | undefined,
  target: string,
  inPlace: boolean,
): FileContent {
  if (!inPlace) assertUnchanged(backing);
  saveInMemory(handle, options, target);
  const content = handle.pathContent?.();
  if (content === undefined) return bytesContent(savedBytes(handle, target));
  if (inPlace) return content;
  return { ...wholeContent(content), verify: () => assertUnchanged(backing) };
}

/** Where a save of `handle` goes: to the file that `backing` has open, or to another one. */
export function saveTarget(
  handle: WasmFileHandle,
  backing: Backing,
  target: string,
  destination: SaveDestination | undefined,
): SaveTarget & { readonly inPlace: boolean } {
  const { originPath, identity } = backing;
  const inPlace = isSameFile(originPath, identity, target);
  return {
    inPlace,
    // The open file must be the version that was opened, whenever the save was called.
    expectation:
      inPlace && identity !== undefined
        ? { kind: "existing", identity }
        : (destination?.expectation() ?? captureDestinationExpectation(target)),
    settled(written) {
      if (written !== undefined) destination?.committed(written);
      if (!inPlace) return;
      if (written === undefined) {
        throw savedButUnusable(
          "the file system does not say which file it is",
          target,
        );
      }
      backing.identity = written;
    },
    // What the handle shows is no longer what its file holds.
    spoiled() {
      if (inPlace) handle.invalidate?.();
    },
  };
}

/** Run a save of `handle`, which cannot be used further where the error says so. */
export function runSave<T>(handle: WasmFileHandle, save: () => T): T {
  try {
    return save();
  } catch (error) {
    if (isTagLibError(error, "HANDLE_INVALIDATED")) handle.invalidate?.();
    throw error;
  }
}

/** The one synchronous full save, shared by save() and saveToFile(). */
export function commitFullSave(
  handle: WasmFileHandle,
  backing: FullBacking,
  path: string,
  options: SaveOptions | undefined,
  destination?: SaveDestination,
): void {
  const target = saveTarget(handle, backing, path, destination);
  const { inPlace } = target;
  runSave(handle, () => {
    commitContent(
      path,
      () => renderContent(handle, backing, options, path, inPlace),
      target,
    );
    if (inPlace) settleSource(handle, path);
  });
}

function settleSource(handle: WasmFileHandle, target: string): void {
  try {
    handle.settleSource?.();
  } catch (cause) {
    throw savedButUnusable(
      "the open file could not go on from what was saved",
      target,
      cause,
    );
  }
}

/** Refuse every save once a failed save settled the live handle invalid. */
export function assertSavableHandle(
  handle: WasmFileHandle,
  target?: string,
): void {
  if (handle.isValid()) return;
  throw taglibError(
    "HANDLE_INVALIDATED",
    "An earlier edit or save failed",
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
      commitFullSave(handle(), current, target, options, destination);
      return current;
    },
  };
}
