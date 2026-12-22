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
import { isSameFile, resolveFileIdentity } from "../utils/file.ts";
import { type FileIdentity, sameFileVersion } from "../utils/file-identity.ts";
import {
  bytesContent,
  captureDestinationExpectation,
  commitContent,
  contentBytes,
  type FileContent,
  isInPlace,
  type SaveTarget,
  wholeContent,
} from "../utils/publish.ts";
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

type FullBacking = Extract<Backing, { kind: "full" }>;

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
): FullBacking {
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

function assertReadable({ originPath, identity }: FullBacking): void {
  if (originPath === undefined) return;
  if (identity === undefined) throw identityUnavailable(originPath, "read");
  if (sameFileVersion(identity, resolveFileIdentity(originPath))) return;
  throw fileChanged(originPath, "It changed before it was read", "read");
}

/**
 * The bytes of a file opened by path, as they were at the last save. The file is read
 * where it is, so it must be the version that was opened, also after the read.
 */
export function readPathContent(
  backing: FullBacking,
  content: FileContent,
): Uint8Array {
  assertReadable(backing);
  const bytes = contentBytes(content);
  assertReadable(backing);
  return bytes;
}

/** What a file opened by path holds since a save to another path, if there was one. */
export function savedElsewhere(
  backing: Backing,
  content: FileContent | undefined,
): Uint8Array | undefined {
  if (backing.kind === "partial" || content === undefined) return undefined;
  return backing.identity === undefined ||
    isInPlace(content, backing.identity.size)
    ? undefined
    : readPathContent(backing, content);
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
 * valid. After any other failure those bytes may be half changed, so the handle is not.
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

function savedBytes(handle: WasmFileHandle, target: string): Uint8Array {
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
): Uint8Array {
  saveInMemory(handle, options, target);
  return savedBytes(handle, target);
}

/**
 * Render a save, and give what it writes to its target. A handle opened by path reads its
 * file while that is written, and only there it can leave in place what has not changed.
 */
function renderContent(
  handle: WasmFileHandle,
  options: SaveOptions | undefined,
  target: string,
  inPlace: boolean,
): FileContent {
  saveInMemory(handle, options, target);
  const content = handle.pathContent?.();
  if (content === undefined) return bytesContent(savedBytes(handle, target));
  return inPlace ? content : wholeContent(content);
}

/** Check that the source of a copy was the same all the time that it was read. */
function assertCopied({ originPath, identity }: FullBacking, target: string) {
  if (originPath === undefined) return;
  const now = resolveFileIdentity(originPath);
  if (sameFileVersion(identity, now)) return;
  throw taglibError(
    "SAVE_FAILED",
    "The opened file changed while it was copied",
    {},
    { operation: "save", path: target },
  );
}

/** Where a save goes: to the file that `backing` has open, or to another one. */
export function saveTarget(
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
      destination?.committed(written);
      if (inPlace) backing.identity = written;
    },
  };
}

/**
 * Run a save of `handle`. One that fails leaves the handle usable, with its edits, unless
 * the file that it has open is half written or no longer what it shows.
 */
export function runSave<T>(
  handle: WasmFileHandle,
  inPlace: boolean,
  save: () => T,
): T {
  try {
    return save();
  } catch (error) {
    if (
      isTagLibError(error, "HANDLE_INVALIDATED") ||
      (inPlace && isTagLibError(error, "SAVE_FAILED"))
    ) {
      handle.invalidate?.();
    }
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
): FileIdentity {
  const target = saveTarget(backing, path, destination);
  const { inPlace } = target;
  return runSave(handle, inPlace, () => {
    if (!inPlace && backing.pathBacked) assertReadable(backing);
    const committed = commitContent(
      path,
      () => renderContent(handle, options, path, inPlace),
      target,
    );
    if (inPlace) settleSource(handle, path);
    else if (backing.pathBacked) assertCopied(backing, path);
    return committed;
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
      const committedIdentity = commitFullSave(
        handle(),
        current,
        target,
        options,
        destination,
      );
      return { backing: current, committedIdentity };
    },
  };
}
