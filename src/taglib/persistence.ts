/**
 * The persistence boundary: the one capability a live handle binds at open.
 *
 * A save is "save the edited object", never "transfer these edits". For a full
 * handle the object's own bytes are the file: a buffer-backed handle saves and
 * hands its bytes to the destination, a path-backed handle saves in place, and
 * a save-as first detaches the untouched source into private bytes and saves
 * the SAME FileRef into them. For a partial handle only the editable regions
 * can be produced, so a different destination is refused rather than filled
 * with a spliced image.
 */
import type { WasmFileHandle, WindowBytes } from "../wasm.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { errorMessage, FileOperationError } from "../errors.ts";
import { writeFileData } from "../utils/write.ts";
import { getPlatformIO } from "../runtime/platform-io.ts";
import {
  type FileIdentity,
  resolveFileIdentity,
  resolveTargetRelation,
  sameFileIdentity,
} from "../utils/file.ts";

/** The editable head, opaque gap and editable tail of a partial load. */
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
      layout: WindowLayout;
    };

export interface Persistence {
  /** Save the live object to `target`; never changes the default destination. */
  saveToFile(target: string, options?: SaveOptions): Promise<void>;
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
): Backing {
  const identity = originPath ? resolveFileIdentity(originPath) : undefined;
  return {
    kind: "partial",
    source,
    layout,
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

function partialDestinationError(
  backing: Extract<Backing, { kind: "partial" }>,
  target: string,
): FileOperationError {
  const { headSize, tailStart, totalSize } = backing.layout;
  const middle = tailStart - headSize;
  const source =
    backing.source === undefined
      ? "an in-memory source (which has no writable path)"
      : typeof backing.source === "string"
        ? backing.source
        : "a File (which has no writable path)";
  return new FileOperationError(
    "write",
    `Cannot save a partially loaded file to a different destination: only bytes 0-${headSize} and ${tailStart}-${totalSize} of ${source} were loaded, so the ${middle} bytes of audio in between cannot be produced. Save in place to the original path, or reopen the file with { partial: false }`,
    target,
  );
}

function identityChangedError(origin: string): FileOperationError {
  return new FileOperationError(
    "write",
    `Cannot save a partially loaded file in place: ${origin} changed since it was opened, and combining the new file with the loaded regions would mix unrelated bytes. Reopen it with { partial: false } and save again`,
    origin,
  );
}

/**
 * Publish the edited head and tail around the source's untouched middle.
 *
 * Writes a temporary sibling, checks its final length, then replaces the
 * destination atomically: the source is never truncated before its middle has
 * been copied.
 */
async function publishWindow(
  backing: Extract<Backing, { kind: "partial" }>,
  window: WindowBytes,
): Promise<WindowLayout> {
  const origin = backing.originPath;
  if (origin === undefined) {
    throw partialDestinationError(backing, origin ?? "");
  }
  const layout = backing.layout;
  const gap = window.gapSize;
  if (gap !== layout.tailStart - layout.headSize) {
    throw new FileOperationError(
      "write",
      `Cannot save a partially loaded file: the editable regions no longer bracket the source range (expected ${layout.tailStart - layout.headSize} bytes, produced ${gap})`,
      origin,
    );
  }
  const io = getPlatformIO();
  try {
    const current = await io.stat(origin);
    if (current.size !== layout.totalSize) {
      throw identityChangedError(origin);
    }
    const now = resolveFileIdentity(origin);
    if (
      backing.identity !== undefined &&
      now !== undefined &&
      !sameFileIdentity(backing.identity, now)
    ) {
      throw identityChangedError(origin);
    }
    const token =
      globalThis.crypto?.randomUUID?.() ??
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const temp = `${origin}.taglib-${token}.tmp`;
    const expected = window.head.length + gap + window.tail.length;
    try {
      await io.writeFile(temp, window.head);
      await io.copyRangeToFile(origin, layout.headSize, layout.tailStart, temp);
      await io.appendFile(temp, window.tail);
      const written = await io.stat(temp);
      if (written.size !== expected) {
        throw new FileOperationError(
          "write",
          `Partially loaded save produced ${written.size} bytes, expected ${expected}`,
          origin,
        );
      }
      await io.rename(temp, origin);
    } catch (error) {
      await io.unlink(temp).catch(() => {});
      throw error;
    }
    return {
      headSize: window.head.length,
      tailStart: window.head.length + gap,
      totalSize: expected,
    };
  } catch (error) {
    if (error instanceof FileOperationError) throw error;
    throw new FileOperationError(
      "write",
      `Cannot save a partially loaded file: ${errorMessage(error)}`,
      origin,
      { cause: error },
    );
  }
}

async function savePartial(
  handle: () => WasmFileHandle,
  backing: Extract<Backing, { kind: "partial" }>,
  target: string,
  options: SaveOptions | undefined,
): Promise<void> {
  const origin = backing.originPath;
  const relation =
    origin !== undefined
      ? resolveTargetRelation(origin, backing.identity, target)
      : ({ relation: "different" } as const);
  if (relation.relation === "indeterminate") {
    throw new FileOperationError(
      "write",
      `Cannot determine whether the save destination is the source file: ${relation.reason}. Refusing to guess, because writing the wrong one can leave the live handle describing a replaced file`,
      target,
    );
  }
  if (
    origin !== undefined &&
    target === origin &&
    backing.identity !== undefined
  ) {
    // Same spelling, different inode: the source was replaced under the
    // handle. The loaded regions describe the old file.
    const now = resolveFileIdentity(origin);
    if (now !== undefined && !sameFileIdentity(backing.identity, now)) {
      throw identityChangedError(origin);
    }
  }
  if (relation.relation !== "same" || origin === undefined) {
    throw partialDestinationError(backing, target);
  }
  const nlink = relation.identity?.nlink ?? backing.identity?.nlink ?? 1;
  if (nlink > 1) {
    throw new FileOperationError(
      "write",
      `Cannot save a partially loaded file in place: ${origin} has ${nlink} hard links, and replacing it atomically would split them. Reopen it with { partial: false } to write through the original inode`,
      origin,
    );
  }
  const h = handle();
  if (!h.save(options)) {
    throw saveError("Failed to save changes", origin);
  }
  const window = h.getWindow?.();
  if (window === undefined) {
    throw saveError(
      "This build cannot read the saved partial regions. Rebuild the Wasm binary",
      origin,
    );
  }
  backing.layout = await publishWindow(backing, window);
  const identity = resolveFileIdentity(origin);
  if (identity !== undefined) {
    backing.identity = identity;
  }
}

export function createPersistence(
  handle: () => WasmFileHandle,
  backing: Backing,
): Persistence {
  return {
    async saveToFile(target, options) {
      if (backing.kind === "partial") {
        await savePartial(handle, backing, target, options);
        return;
      }
      await saveFull(handle, backing, target, options);
    },
  };
}
