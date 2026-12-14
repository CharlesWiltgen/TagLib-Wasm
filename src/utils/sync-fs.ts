/**
 * Synchronous file publication for `AudioFile.save()` (a synchronous API).
 *
 * The same policy as the async `publishInPlace`: write a temporary sibling and
 * rename over the destination (atomic); a hard-linked destination is written
 * through the inode instead, because a rename would split its links.
 */
import { FileOperationError } from "../errors.ts";
import { isDeno } from "../runtime/detector.ts";
import { getNodeFsSync } from "./node-fs.ts";

type SyncWriters = {
  writeFileSync: (path: string, data: Uint8Array) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  removeSync: (path: string) => void;
};

function syncWriters(): SyncWriters | undefined {
  if (isDeno()) {
    const d = (globalThis as { Deno?: typeof Deno }).Deno;
    if (d !== undefined) {
      return {
        writeFileSync: (p, data) => d.writeFileSync(p, data),
        renameSync: (a, b) => d.renameSync(a, b),
        removeSync: (p) => d.removeSync(p),
      };
    }
  }
  const fs = getNodeFsSync();
  if (
    fs?.writeFileSync !== undefined &&
    fs.renameSync !== undefined &&
    fs.unlinkSync !== undefined
  ) {
    return {
      writeFileSync: fs.writeFileSync,
      renameSync: fs.renameSync,
      removeSync: fs.unlinkSync,
    };
  }
  return undefined;
}

/** Publish `bytes` to `path`: atomic rename, or in place for hard links. */
export function publishSync(
  path: string,
  bytes: Uint8Array,
  nlink: number,
): void {
  const writers = syncWriters();
  if (writers === undefined) {
    throw new FileOperationError(
      "write",
      "Synchronous file writes are not available in this runtime",
      path,
    );
  }
  if (nlink > 1) {
    try {
      writers.writeFileSync(path, bytes);
      return;
    } catch (error) {
      throw new FileOperationError("write", (error as Error).message, path);
    }
  }
  const token =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const temp = `${path}.taglib-${token}.tmp`;
  try {
    writers.writeFileSync(temp, bytes);
    writers.renameSync(temp, path);
  } catch (error) {
    try {
      writers.removeSync(temp);
    } catch {
      // The temp file was never created or is already gone.
    }
    throw new FileOperationError("write", (error as Error).message, path);
  }
}
