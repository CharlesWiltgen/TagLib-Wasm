/**
 * Transactional file publication, shared by full and partial saves (async and
 * sync).
 *
 * Policy: resolve a symlink destination to its real path (preserving the link),
 * stat the destination fresh, write through the inode when it has hard links,
 * otherwise write a checked temp sibling created with the destination's mode
 * (0600 for a new destination), fsync, close, chmod and rename atomically over
 * the resolved destination. A failure never leaves a temp file behind or
 * truncates the destination first.
 */
import {
  EnvironmentError,
  errorMessage,
  FileOperationError,
} from "../errors.ts";
import { isDeno } from "../runtime/detector.ts";
import { getPlatformIO, type PlatformIO } from "../runtime/platform-io.ts";
import { getNodeFsSync, type NodeFsLike } from "./node-fs.ts";
import { writeFileData } from "./write.ts";

const NEW_FILE_MODE = 0o600;

type StatLike = { nlink?: number | bigint; mode?: number | bigint };

type SyncFs = {
  realpath(path: string): string;
  stat(path: string): StatLike;
  openExclusive(path: string, mode: number): number;
  write(fd: number, data: Uint8Array): void;
  fsync(fd: number): void;
  close(fd: number): void;
  chmod(path: string, mode: number): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
  writeExisting(path: string, data: Uint8Array): void;
};

type NodeFs = NodeFsLike & {
  realpathSync: (path: string) => string;
  openSync: (path: string, flags: string, mode?: number) => number;
  writeSync: (fd: number, data: Uint8Array) => number;
  fsyncSync: (fd: number) => void;
  closeSync: (fd: number) => void;
  chmodSync: (path: string, mode: number) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  unlinkSync: (path: string) => void;
  writeFileSync: (path: string, data: Uint8Array) => void;
};

type DenoFileSync = {
  writeSync(data: Uint8Array): number;
  syncSync?: () => void;
  closeSync?: () => void;
  close?: () => void;
};

type DenoSync = {
  realPathSync?: (path: string) => string;
  statSync(path: string): StatLike;
  openSync(path: string, options: unknown): DenoFileSync;
  chmodSync?: (path: string, mode: number) => void;
  renameSync(from: string, to: string): void;
  removeSync(path: string): void;
  writeFileSync(path: string, data: Uint8Array): void;
};

function isNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    code === "ENOENT" ||
    (error instanceof Error &&
      (error.name === "NotFound" || error.name === "NotFoundError"))
  );
}

function modeOf(stat: StatLike): number {
  if (stat.mode === undefined) return NEW_FILE_MODE;
  return Number(stat.mode) & 0o777;
}

function nlinkOf(stat: StatLike): number {
  if (stat.nlink === undefined) return 1;
  return Number(stat.nlink);
}

function tempPath(resolved: string): string {
  const token =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${resolved}.taglib-${token}.tmp`;
}

function toWriteError(error: unknown, target: string): FileOperationError {
  if (error instanceof FileOperationError) return error;
  return new FileOperationError("write", errorMessage(error), target, {
    cause: error,
  });
}

function hasNodeSyncFs(fs: NodeFsLike | null): fs is NodeFs {
  if (fs === null) return false;
  const methods: Record<string, unknown> = fs;
  return [
    "realpathSync",
    "openSync",
    "writeSync",
    "fsyncSync",
    "closeSync",
    "chmodSync",
    "renameSync",
    "unlinkSync",
    "writeFileSync",
  ].every((name) => typeof methods[name] === "function");
}

function writeLoop(
  write: (chunk: Uint8Array) => number,
  data: Uint8Array,
): void {
  let offset = 0;
  while (offset < data.length) {
    const wrote = write(data.subarray(offset));
    if (wrote <= 0) throw new Error("Short write");
    offset += wrote;
  }
}

function nodeSyncFs(): SyncFs | undefined {
  const fs = getNodeFsSync();
  if (!hasNodeSyncFs(fs)) return undefined;
  return {
    realpath: (p) => fs.realpathSync(p),
    stat: (p) => {
      const info = fs.statSync(p) as StatLike;
      return info;
    },
    openExclusive: (p, mode) => fs.openSync(p, "wx", mode),
    write: (fd, data) => writeLoop((chunk) => fs.writeSync(fd, chunk), data),
    fsync: (fd) => fs.fsyncSync(fd),
    close: (fd) => fs.closeSync(fd),
    chmod: (p, mode) => fs.chmodSync(p, mode),
    rename: (a, b) => fs.renameSync(a, b),
    unlink: (p) => fs.unlinkSync(p),
    writeExisting: (p, data) => fs.writeFileSync(p, data),
  };
}

function denoSyncFs(): SyncFs | undefined {
  const deno = (globalThis as { Deno?: unknown }).Deno as DenoSync | undefined;
  if (deno === undefined || typeof deno.openSync !== "function") {
    return undefined;
  }
  // Deno's sync open returns an object rather than an fd; hand SyncFs a
  // synthetic descriptor and keep the object in a per-adapter table.
  const files = new Map<number, DenoFileSync>();
  let nextFd = 1e6;
  return {
    realpath: (p) => deno.realPathSync?.(p) ?? p,
    stat: (p) => deno.statSync(p),
    openExclusive: (p, mode) => {
      const fd = nextFd++;
      files.set(fd, deno.openSync(p, { write: true, createNew: true, mode }));
      return fd;
    },
    write: (fd, data) => {
      const file = files.get(fd);
      if (file === undefined) throw new Error("Unknown file descriptor");
      writeLoop((chunk) => file.writeSync(chunk), data);
    },
    fsync: (fd) => {
      files.get(fd)?.syncSync?.();
    },
    close: (fd) => {
      const file = files.get(fd);
      files.delete(fd);
      if (file === undefined) return;
      if (typeof file.closeSync === "function") {
        file.closeSync();
        return;
      }
      void Promise.resolve(file.close?.()).catch(() => {});
    },
    chmod: (p, mode) => deno.chmodSync?.(p, mode),
    rename: (a, b) => deno.renameSync(a, b),
    unlink: (p) => deno.removeSync(p),
    writeExisting: (p, data) => deno.writeFileSync(p, data),
  };
}

function syncFs(): SyncFs | undefined {
  return isDeno() ? denoSyncFs() : nodeSyncFs();
}

async function resolvedTarget(io: PlatformIO, target: string): Promise<string> {
  if (io.realpath === undefined) return target;
  try {
    return await io.realpath(target);
  } catch {
    return target;
  }
}

async function statExisting(
  io: PlatformIO,
  resolved: string,
): Promise<StatLike | undefined> {
  try {
    return await io.stat(resolved);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function writeAtomic(
  io: PlatformIO,
  resolved: string,
  bytes: Uint8Array,
  mode: number,
): Promise<void> {
  const temp = tempPath(resolved);
  try {
    if (io.writeTempFile !== undefined) {
      await io.writeTempFile(temp, bytes, mode);
    } else {
      await io.writeFile(temp, bytes);
    }
    await io.rename(temp, resolved);
  } catch (error) {
    await io.unlink(temp).catch(() => {});
    throw error;
  }
}

function writeAtomicSync(
  fs: SyncFs,
  resolved: string,
  bytes: Uint8Array,
  mode: number,
): void {
  const temp = tempPath(resolved);
  let fd: number | undefined;
  try {
    fd = fs.openExclusive(temp, mode);
    fs.write(fd, bytes);
    fs.fsync(fd);
    fs.close(fd);
    fd = undefined;
    fs.chmod(temp, mode);
    fs.rename(temp, resolved);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.close(fd);
      } catch {
        // The descriptor was already closed or never usable.
      }
    }
    try {
      fs.unlink(temp);
    } catch {
      // The temp file was never created or is already gone.
    }
    throw error;
  }
}

function statExistingSync(fs: SyncFs, resolved: string): StatLike | undefined {
  try {
    return fs.stat(resolved);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

function resolvedTargetSync(fs: SyncFs, target: string): string {
  try {
    return fs.realpath(target);
  } catch {
    return target;
  }
}

/** Publish `bytes` to `target` (atomic rename, or through the inode for links). */
export async function publishFile(
  target: string,
  bytes: Uint8Array,
): Promise<void> {
  try {
    const io = getPlatformIO();
    const resolved = await resolvedTarget(io, target);
    const info = await statExisting(io, resolved);
    if (info !== undefined && nlinkOf(info) > 1) {
      await writeFileData(resolved, bytes);
      return;
    }
    const mode = info !== undefined ? modeOf(info) : NEW_FILE_MODE;
    await writeAtomic(io, resolved, bytes, mode);
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    throw toWriteError(error, target);
  }
}

/** Synchronous twin of {@link publishFile}. */
export function publishFileSync(target: string, bytes: Uint8Array): void {
  const fs = syncFs();
  if (fs === undefined) {
    throw new FileOperationError(
      "write",
      "Synchronous file writes are not available in this runtime",
      target,
    );
  }
  try {
    const resolved = resolvedTargetSync(fs, target);
    const info = statExistingSync(fs, resolved);
    if (info !== undefined && nlinkOf(info) > 1) {
      fs.writeExisting(resolved, bytes);
      return;
    }
    const mode = info !== undefined ? modeOf(info) : NEW_FILE_MODE;
    writeAtomicSync(fs, resolved, bytes, mode);
  } catch (error) {
    throw toWriteError(error, target);
  }
}
