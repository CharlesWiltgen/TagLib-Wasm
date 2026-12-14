/**
 * Transactional file publication, shared by full and partial saves (async and
 * sync).
 *
 * Policy: resolve a symlink destination to its real path (preserving the link;
 * a dangling symlink is an error, never a new destination), stat the
 * destination fresh and verify the expected identity immediately before
 * commit, write through the inode when it has hard links (non-atomic by
 * design, so both the link and its aliases see the edit), otherwise write a
 * checked temp sibling created with the destination's mode (0600 for a new
 * destination), fsync, close, chmod and stat once more before renaming
 * atomically over the resolved destination. A failure never leaves a temp
 * file behind or truncates the destination for atomic publication; the
 * hard-link write-through is the documented exception (it truncates and
 * rewrites the shared inode through a verified descriptor, non-atomic by
 * design).
 */
import {
  EnvironmentError,
  errorMessage,
  FileOperationError,
} from "../errors.ts";
import { isDeno } from "../runtime/detector.ts";
import { getPlatformIO, type PlatformIO } from "../runtime/platform-io.ts";
import {
  type FileIdentity,
  sameFileVersion,
  type TargetRelation,
} from "./file.ts";
import { getNodeFsSync, type NodeFsLike } from "./node-fs.ts";

const NEW_FILE_MODE = 0o600;

type StatLike = {
  nlink?: number | bigint;
  mode?: number | bigint;
  dev?: number | bigint;
  ino?: number | bigint;
  size?: number | bigint;
  mtimeMs?: number | bigint;
};

type SyncFs = {
  realpath(path: string): string;
  lstat(path: string): { isSymbolicLink?: boolean };
  stat(path: string): StatLike;
  openExclusive(path: string, mode: number): number;
  openExisting(path: string): number;
  fstat(fd: number): StatLike;
  truncate(fd: number): void;
  write(fd: number, data: Uint8Array): void;
  fsync(fd: number): void;
  close(fd: number): void;
  chmod(path: string, mode: number): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
};

type NodeFs = NodeFsLike & {
  realpathSync: (path: string) => string;
  lstatSync: (path: string) => {
    isSymbolicLink?: boolean | (() => boolean);
  };
  openSync: (path: string, flags: string, mode?: number) => number;
  fstatSync: (fd: number) => unknown;
  ftruncateSync: (fd: number, len: number) => void;
  writeSync: (fd: number, data: Uint8Array) => number;
  fsyncSync: (fd: number) => void;
  closeSync: (fd: number) => void;
  chmodSync: (path: string, mode: number) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  unlinkSync: (path: string) => void;
};

type DenoFileSync = {
  writeSync(data: Uint8Array): number;
  statSync?: () => unknown;
  truncateSync?: (len: number) => void;
  syncSync?: () => void;
  closeSync?: () => void;
  close?: () => void;
};

type DenoSync = {
  realPathSync?: (path: string) => string;
  lstatSync?: (path: string) => { isSymbolicLink?: boolean };
  statSync(path: string): StatLike;
  openSync(path: string, options: unknown): DenoFileSync;
  chmodSync?: (path: string, mode: number) => void;
  renameSync(from: string, to: string): void;
  removeSync(path: string): void;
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
    "lstatSync",
    "openSync",
    "fstatSync",
    "ftruncateSync",
    "writeSync",
    "fsyncSync",
    "closeSync",
    "chmodSync",
    "renameSync",
    "unlinkSync",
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
    lstat: (p) => {
      const info = fs.lstatSync(p);
      const link =
        typeof info.isSymbolicLink === "function"
          ? info.isSymbolicLink()
          : info.isSymbolicLink === true;
      return { isSymbolicLink: link };
    },
    stat: (p) => {
      const info = fs.statSync(p) as StatLike;
      return info;
    },
    openExclusive: (p, mode) => fs.openSync(p, "wx", mode),
    openExisting: (p) => fs.openSync(p, "r+"),
    fstat: (fd) => fs.fstatSync(fd) as StatLike,
    truncate: (fd) => fs.ftruncateSync(fd, 0),
    write: (fd, data) => writeLoop((chunk) => fs.writeSync(fd, chunk), data),
    fsync: (fd) => fs.fsyncSync(fd),
    close: (fd) => fs.closeSync(fd),
    chmod: (p, mode) => fs.chmodSync(p, mode),
    rename: (a, b) => fs.renameSync(a, b),
    unlink: (p) => fs.unlinkSync(p),
  };
}

type DenoStatInfo = {
  nlink?: number | bigint;
  mode?: number | bigint;
  dev?: number | null;
  ino?: number | null;
  size?: number;
  mtime?: Date | number | null;
  mtimeMs?: number;
};

function denoStatLike(info: DenoStatInfo): StatLike {
  return {
    ...(info.nlink !== undefined ? { nlink: info.nlink } : {}),
    ...(info.mode !== undefined ? { mode: info.mode } : {}),
    dev: typeof info.dev === "number" ? info.dev : 0,
    ino: typeof info.ino === "number" ? info.ino : 0,
    size: info.size ?? 0,
    mtimeMs:
      typeof info.mtimeMs === "number"
        ? info.mtimeMs
        : info.mtime instanceof Date
          ? info.mtime.getTime()
          : typeof info.mtime === "number"
            ? info.mtime
            : 0,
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
  const fileFor = (fd: number): DenoFileSync => {
    const file = files.get(fd);
    if (file === undefined) throw new Error("Unknown file descriptor");
    return file;
  };
  return {
    realpath: (p) => deno.realPathSync?.(p) ?? p,
    lstat: (p) => deno.lstatSync?.(p) ?? { isSymbolicLink: false },
    stat: (p) => denoStatLike(deno.statSync(p) as DenoStatInfo),
    openExclusive: (p, mode) => {
      const fd = nextFd++;
      files.set(fd, deno.openSync(p, { write: true, createNew: true, mode }));
      return fd;
    },
    openExisting: (p) => {
      const fd = nextFd++;
      files.set(fd, deno.openSync(p, { read: true, write: true }));
      return fd;
    },
    fstat: (fd) => {
      const stat = fileFor(fd).statSync;
      if (typeof stat !== "function") {
        throw new Error("The runtime cannot fstat an open file");
      }
      return denoStatLike(stat.call(fileFor(fd)) as DenoStatInfo);
    },
    truncate: (fd) => {
      const file = fileFor(fd);
      if (typeof file.truncateSync !== "function") {
        throw new Error("The runtime cannot truncate an open file");
      }
      file.truncateSync(0);
    },
    write: (fd, data) => {
      writeLoop((chunk) => fileFor(fd).writeSync(chunk), data);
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
  };
}

function syncFs(): SyncFs | undefined {
  return isDeno() ? denoSyncFs() : nodeSyncFs();
}

/** Publication must know what it is replacing: an existing identity or absence. */
export type PublishExpectation =
  | { readonly kind: "absent" }
  | { readonly kind: "existing"; readonly identity?: FileIdentity };

export function publicationExpectation(
  relation: TargetRelation,
  sourceIdentity?: FileIdentity,
): PublishExpectation {
  if (relation.relation === "same") {
    const identity = sourceIdentity ?? relation.identity;
    return identity === undefined
      ? { kind: "existing" }
      : { kind: "existing", identity };
  }
  if (
    (relation.relation === "different" || relation.relation === "changed") &&
    relation.exists
  ) {
    return relation.identity === undefined
      ? { kind: "existing" }
      : { kind: "existing", identity: relation.identity };
  }
  return { kind: "absent" };
}

function identityFromStat(
  info: StatLike | undefined,
): FileIdentity | undefined {
  if (info === undefined) return undefined;
  const ino = Number(info.ino);
  if (!Number.isFinite(ino) || ino === 0) return undefined;
  const dev = Number(info.dev ?? 0);
  if (!Number.isFinite(dev)) return undefined;
  return {
    dev,
    ino,
    nlink: nlinkOf(info),
    size: Number(info.size ?? 0),
    mtimeMs: Number(info.mtimeMs ?? 0),
  };
}

function destinationChanged(target: string): FileOperationError {
  return new FileOperationError(
    "write",
    `${target} changed before the save could be committed. Nothing was written`,
    target,
  );
}

function hardLinkRaceError(target: string): FileOperationError {
  return new FileOperationError(
    "write",
    `${target} changed before the save could be committed: it now has hard links. Nothing was written`,
    target,
  );
}

function committedIdentityError(target: string): FileOperationError {
  return new FileOperationError(
    "write",
    `Cannot establish the committed file's identity for ${target}; the live handle will not adopt an unknown generation`,
    target,
  );
}

function checkExpectation(
  expectation: PublishExpectation,
  info: StatLike | undefined,
  target: string,
): void {
  if (expectation.kind === "absent") {
    if (info !== undefined) throw destinationChanged(target);
    return;
  }
  if (info === undefined) throw destinationChanged(target);
  if (expectation.identity === undefined) return;
  const current = identityFromStat(info);
  if (
    current === undefined ||
    !sameFileVersion(expectation.identity, current)
  ) {
    throw destinationChanged(target);
  }
}

async function resolvedTarget(io: PlatformIO, target: string): Promise<string> {
  if (io.realpath === undefined) return target;
  try {
    return await io.realpath(target);
  } catch (error) {
    if (io.lstat === undefined) {
      if (isNotFound(error)) return target;
      throw error;
    }
    let link: { isSymbolicLink?: boolean };
    try {
      link = await io.lstat(target);
    } catch (statError) {
      if (isNotFound(statError) && isNotFound(error)) return target;
      throw error;
    }
    if (link.isSymbolicLink === true) {
      throw new FileOperationError(
        "write",
        `Cannot publish to ${target}: the symlink target cannot be resolved`,
        target,
      );
    }
    throw error;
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

async function ensureResolvedTarget(
  io: PlatformIO,
  target: string,
  resolved: string,
): Promise<void> {
  const now = await resolvedTarget(io, target);
  if (now !== resolved) throw destinationChanged(target);
}

function ensureResolvedTargetSync(
  fs: SyncFs,
  target: string,
  resolved: string,
): void {
  const now = resolvedTargetSync(fs, target);
  if (now !== resolved) throw destinationChanged(target);
}

async function writeAtomic(
  io: PlatformIO,
  resolved: string,
  target: string,
  bytes: Uint8Array,
  mode: number,
  expectation: PublishExpectation,
): Promise<FileIdentity> {
  const temp = tempPath(resolved);
  try {
    if (io.writeTempFile !== undefined) {
      await io.writeTempFile(temp, bytes, mode);
    } else {
      await io.writeFile(temp, bytes);
    }
    const tempIdentity = identityFromStat(await statExisting(io, temp));
    if (tempIdentity === undefined) throw committedIdentityError(target);
    const current = await statExisting(io, resolved);
    checkExpectation(expectation, current, target);
    if (current !== undefined && nlinkOf(current) > 1) {
      throw hardLinkRaceError(target);
    }
    // Last check immediately before the rename: still the same resolved target.
    await ensureResolvedTarget(io, target, resolved);
    await io.rename(temp, resolved);
    // The temp inode becomes the destination inode; never re-stat the path.
    return tempIdentity;
  } catch (error) {
    await io.unlink(temp).catch(() => {});
    throw error;
  }
}

function writeAtomicSync(
  fs: SyncFs,
  resolved: string,
  target: string,
  bytes: Uint8Array,
  mode: number,
  expectation: PublishExpectation,
): FileIdentity {
  const temp = tempPath(resolved);
  let fd: number | undefined;
  try {
    fd = fs.openExclusive(temp, mode);
    fs.write(fd, bytes);
    fs.fsync(fd);
    fs.close(fd);
    fd = undefined;
    fs.chmod(temp, mode);
    const tempIdentity = identityFromStat(statExistingSync(fs, temp));
    if (tempIdentity === undefined) throw committedIdentityError(target);
    const current = statExistingSync(fs, resolved);
    checkExpectation(expectation, current, target);
    if (current !== undefined && nlinkOf(current) > 1) {
      throw hardLinkRaceError(target);
    }
    // Last check immediately before the rename: still the same resolved target.
    ensureResolvedTargetSync(fs, target, resolved);
    fs.rename(temp, resolved);
    // The temp inode becomes the destination inode; never re-stat the path.
    return tempIdentity;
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
  } catch (error) {
    let link: { isSymbolicLink?: boolean };
    try {
      link = fs.lstat(target);
    } catch (statError) {
      if (isNotFound(statError) && isNotFound(error)) return target;
      throw error;
    }
    if (link.isSymbolicLink === true) {
      throw new FileOperationError(
        "write",
        `Cannot publish to ${target}: the symlink target cannot be resolved`,
        target,
      );
    }
    throw error;
  }
}

async function writeThrough(
  io: PlatformIO,
  target: string,
  resolved: string,
  bytes: Uint8Array,
  expectation: PublishExpectation,
  info: StatLike,
): Promise<FileIdentity> {
  const expected =
    (expectation.kind === "existing" ? expectation.identity : undefined) ??
    identityFromStat(info);
  if (expected === undefined) throw committedIdentityError(target);
  if (io.writeExistingVerified === undefined) {
    throw new FileOperationError(
      "write",
      "This runtime cannot verify an existing file's identity before writing through it",
      target,
    );
  }
  const after = await io.writeExistingVerified(
    resolved,
    bytes,
    async (stat) => {
      const current = identityFromStat(stat);
      if (current === undefined || !sameFileVersion(expected, current)) {
        throw destinationChanged(target);
      }
      await ensureResolvedTarget(io, target, resolved);
    },
  );
  const committed = identityFromStat(after);
  if (committed === undefined) throw committedIdentityError(target);
  return committed;
}

function writeThroughSync(
  fs: SyncFs,
  target: string,
  resolved: string,
  bytes: Uint8Array,
  expectation: PublishExpectation,
  info: StatLike,
): FileIdentity {
  const expected =
    (expectation.kind === "existing" ? expectation.identity : undefined) ??
    identityFromStat(info);
  if (expected === undefined) throw committedIdentityError(target);
  let fd: number | undefined;
  try {
    fd = fs.openExisting(resolved);
    const current = identityFromStat(fs.fstat(fd));
    if (current === undefined || !sameFileVersion(expected, current)) {
      throw destinationChanged(target);
    }
    ensureResolvedTargetSync(fs, target, resolved);
    fs.truncate(fd);
    fs.write(fd, bytes);
    const after = identityFromStat(fs.fstat(fd));
    if (after === undefined) throw committedIdentityError(target);
    fs.close(fd);
    fd = undefined;
    return after;
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.close(fd);
      } catch {
        // The descriptor was already closed or never usable.
      }
    }
    throw error;
  }
}

/** Publish `bytes` to `target` (atomic rename, or through the inode for links). */
export async function publishFile(
  target: string,
  bytes: Uint8Array,
  expectation: PublishExpectation,
): Promise<FileIdentity> {
  try {
    const io = getPlatformIO();
    const resolved = await resolvedTarget(io, target);
    const info = await statExisting(io, resolved);
    checkExpectation(expectation, info, target);
    if (info !== undefined && nlinkOf(info) > 1) {
      // Hard links share one inode: rename would split them, so the bytes are
      // written through the verified inode (non-atomic by design).
      return await writeThrough(io, target, resolved, bytes, expectation, info);
    }
    const mode = info !== undefined ? modeOf(info) : NEW_FILE_MODE;
    return await writeAtomic(io, resolved, target, bytes, mode, expectation);
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    throw toWriteError(error, target);
  }
}

/** Publish bytes in place to an existing file (audio-file utilities). */
export async function publishExistingFile(
  target: string,
  bytes: Uint8Array,
  identity?: FileIdentity,
): Promise<void> {
  await publishFile(
    target,
    bytes,
    identity === undefined
      ? { kind: "existing" }
      : { kind: "existing", identity },
  );
}

/** Synchronous twin of {@link publishFile}. */
export function publishFileSync(
  target: string,
  bytes: Uint8Array,
  expectation: PublishExpectation,
): FileIdentity {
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
    checkExpectation(expectation, info, target);
    if (info !== undefined && nlinkOf(info) > 1) {
      // Non-atomic write-through: both names keep the shared inode.
      return writeThroughSync(fs, target, resolved, bytes, expectation, info);
    }
    const mode = info !== undefined ? modeOf(info) : NEW_FILE_MODE;
    return writeAtomicSync(fs, resolved, target, bytes, mode, expectation);
  } catch (error) {
    throw toWriteError(error, target);
  }
}
