/**
 * Transactional file publication, shared by full and partial saves.
 *
 * The commit itself is synchronous — no `await` separates verification from
 * the rename/write-through, so JavaScript cannot interleave a replacement:
 * canonicalize the destination with filesystem-faithful realpath (preserving
 * the link; a dangling symlink is an error, never a new destination), stat the
 * destination and verify the expected identity and hard-link count, capture
 * its mode, write a temp sibling created exclusively with that mode (0600 for
 * a new destination), fsync, close, verify the temp identity, revalidate the
 * requested path and destination identity, apply the current mode to the temp,
 * then rename atomically over the resolved destination (or write through the
 * verified descriptor when it has hard links — non-atomic by design, so both
 * the link and its aliases see the edit). A missing destination binds a
 * canonical parent path and that parent's identity; an unresolvable parent or
 * an unavailable parent identity is indeterminate and refused. A replacement
 * performed by another process after the final check remains an OS-level race;
 * for absent destinations the same synchronous stat/link check is that
 * boundary.
 *
 * Temp cleanup is ownership-checked on both success and failure: the temp
 * pathname is unlinked only when an lstat shows a regular file whose
 * descriptor-derived identity still matches the publication's own temp; an
 * unowned or unverifiable entry is left alone. The hard-link write-through is
 * the documented exception to atomic publication (it truncates and rewrites
 * the shared inode through a verified descriptor).
 */
import { errorMessage, FileOperationError } from "../errors.ts";
import { isDeno } from "../runtime/detector.ts";
import {
  identityFromStat,
  sameFileIdentity,
  sameFileVersion,
  type FileIdentity,
} from "./file-identity.ts";
import { type TargetRelation } from "./file.ts";
import { getNodeFsSync, type NodeFsLike, nodeRealpathSync } from "./node-fs.ts";
import { joinHostPath, splitHostPath } from "./path.ts";

const NEW_FILE_MODE = 0o600;

type StatLike = {
  nlink?: number | bigint | null;
  mode?: number | bigint | null;
  dev?: number | bigint | null;
  ino?: number | bigint | null;
  size?: number | bigint | null;
  mtimeMs?: number | bigint | null;
  mtimeNs?: number | bigint | null;
};

type DirEntryLike = StatLike & {
  isSymbolicLink?: boolean;
  isFile?: boolean;
};

type SyncFs = {
  realpath(path: string): string;
  lstat(path: string): DirEntryLike;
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
  link(from: string, to: string): void;
  unlink(path: string): void;
};

type NodeFs = NodeFsLike & {
  realpathSync: NonNullable<NodeFsLike["realpathSync"]>;
  lstatSync: (
    path: string,
    options?: unknown,
  ) => {
    isSymbolicLink?: boolean | (() => boolean);
    isFile?: boolean | (() => boolean);
  };
  openSync: (path: string, flags: string, mode?: number) => number;
  fstatSync: (fd: number, options?: unknown) => unknown;
  ftruncateSync: (fd: number, len: number) => void;
  writeSync: (fd: number, data: Uint8Array) => number;
  fsyncSync: (fd: number) => void;
  closeSync: (fd: number) => void;
  chmodSync: (path: string, mode: number) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  linkSync: (existingPath: string, newPath: string) => void;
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
  lstatSync?: (path: string) => {
    isSymbolicLink?: boolean | (() => boolean);
    isSymlink?: boolean;
    isFile?: boolean | (() => boolean);
  };
  statSync(path: string): unknown;
  openSync(path: string, options: unknown): DenoFileSync;
  chmodSync?: (path: string, mode: number) => void;
  renameSync(from: string, to: string): void;
  removeSync(path: string): void;
  linkSync?: (existingPath: string, newPath: string) => void;
};

function isNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    code === "ENOENT" ||
    (error instanceof Error &&
      (error.name === "NotFound" || error.name === "NotFoundError"))
  );
}

function isAlreadyExists(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    code === "EEXIST" ||
    (error instanceof Error &&
      (error.name === "AlreadyExists" || error.name === "Exists"))
  );
}

function modeOf(stat: StatLike): number {
  if (stat.mode === undefined || stat.mode === null) return NEW_FILE_MODE;
  return Number(stat.mode) & 0o777;
}

function nlinkOf(stat: StatLike): number {
  if (stat.nlink === undefined || stat.nlink === null) return 1;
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
    "linkSync",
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
    realpath: (p) => {
      const resolved = nodeRealpathSync(fs, p);
      if (resolved === undefined) {
        throw new Error("node:fs realpathSync is unavailable");
      }
      return resolved;
    },
    lstat: (p) => {
      const info = fs.lstatSync(p, { bigint: true });
      const link =
        typeof info.isSymbolicLink === "function"
          ? info.isSymbolicLink()
          : info.isSymbolicLink === true;
      const file =
        typeof info.isFile === "function"
          ? info.isFile()
          : info.isFile === true;
      return {
        ...(info as unknown as StatLike),
        isSymbolicLink: link,
        isFile: file,
      };
    },
    stat: (p) => fs.statSync(p, { bigint: true }) as StatLike,
    openExclusive: (p, mode) => fs.openSync(p, "wx", mode),
    openExisting: (p) => fs.openSync(p, "r+"),
    fstat: (fd) => fs.fstatSync(fd, { bigint: true }) as StatLike,
    truncate: (fd) => fs.ftruncateSync(fd, 0),
    write: (fd, data) => writeLoop((chunk) => fs.writeSync(fd, chunk), data),
    fsync: (fd) => fs.fsyncSync(fd),
    close: (fd) => fs.closeSync(fd),
    chmod: (p, mode) => fs.chmodSync(p, mode),
    rename: (a, b) => fs.renameSync(a, b),
    link: (a, b) => fs.linkSync(a, b),
    unlink: (p) => fs.unlinkSync(p),
  };
}

type DenoStatInfo = {
  nlink?: number | null;
  mode?: number | null;
  dev?: number | null;
  ino?: number | null;
  size?: number | null;
  mtime?: Date | number | null;
  mtimeMs?: number | null;
};

function denoStatLike(info: DenoStatInfo): StatLike {
  return {
    ...(typeof info.nlink === "number" ? { nlink: info.nlink } : {}),
    ...(typeof info.mode === "number" ? { mode: info.mode } : {}),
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
    realpath: (p) => {
      const real = deno.realPathSync;
      if (typeof real !== "function") {
        throw new Error("The runtime cannot resolve real paths synchronously");
      }
      return real(p);
    },
    lstat: (p) => {
      const info = deno.lstatSync?.(p);
      if (info === undefined) return { isSymbolicLink: false };
      const linkFlag = info.isSymbolicLink ?? info.isSymlink;
      const link =
        typeof linkFlag === "function"
          ? linkFlag.call(info)
          : linkFlag === true;
      const fileFlag = info.isFile;
      const file =
        typeof fileFlag === "function"
          ? fileFlag.call(info)
          : fileFlag === true;
      return {
        ...denoStatLike(info as DenoStatInfo),
        isSymbolicLink: link,
        isFile: file,
      };
    },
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
      const file = fileFor(fd);
      if (typeof file.statSync !== "function") {
        throw new Error("The runtime cannot fstat an open file");
      }
      return denoStatLike(file.statSync() as DenoStatInfo);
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
    link: (a, b) => {
      if (typeof deno.linkSync !== "function") {
        throw new Error("The runtime cannot link files synchronously");
      }
      deno.linkSync(a, b);
    },
    unlink: (p) => deno.removeSync(p),
  };
}

function syncFs(): SyncFs | undefined {
  return isDeno() ? denoSyncFs() : nodeSyncFs();
}

/** Publication must know what it is replacing: an existing identity or absence. */
export type PublishExpectation =
  | {
      readonly kind: "absent";
      /** Canonical parent directory captured at validation, when resolvable. */
      readonly parent?: string;
      /** Canonical destination spelling captured at validation. */
      readonly resolved?: string;
      /** Parent directory identity captured at validation. */
      readonly parentIdentity?: FileIdentity;
      /** Why validation could not capture a canonical parent. */
      readonly indeterminate?: string;
    }
  | {
      readonly kind: "existing";
      readonly identity: FileIdentity;
      /** Expected hard-link count captured at validation. */
      readonly nlink?: number;
      /** Canonical target path captured at validation. */
      readonly resolved?: string;
      /** Canonical parent directory of the resolved target. */
      readonly parent?: string;
      /** Parent directory identity captured at validation. */
      readonly parentIdentity?: FileIdentity;
      /** Why validation could not capture the canonical target/parent. */
      readonly indeterminate?: string;
    };

function captureAbsentExpectation(target: string): PublishExpectation {
  const fs = syncFs();
  if (fs === undefined) return { kind: "absent" };
  const { parent, leaf } = splitHostPath(target);
  if (leaf === "") {
    return {
      kind: "absent",
      indeterminate: "the destination path has no file name",
    };
  }
  const parentPath = parent === "" ? "." : parent;
  try {
    const resolvedParent = fs.realpath(parentPath);
    const parentIdentity = identityFromStat(
      statExistingSync(fs, resolvedParent),
    );
    if (parentIdentity === undefined) {
      return {
        kind: "absent",
        indeterminate: `cannot establish the identity of the destination's parent directory (${resolvedParent})`,
      };
    }
    return {
      kind: "absent",
      parent: resolvedParent,
      resolved: joinHostPath(resolvedParent, leaf),
      parentIdentity,
    };
  } catch (error) {
    return { kind: "absent", indeterminate: errorMessage(error) };
  }
}

/**
 * Split a canonical realpath result with the grammar that produced it. Host
 * realpaths on POSIX start with "/", including when a caller bound a Windows
 * shape on a POSIX host; Windows realpaths are drive/UNC paths.
 */
function splitResolvedHostPath(path: string): {
  readonly parent: string;
  readonly leaf: string;
} {
  return splitHostPath(path, { windows: !path.startsWith("/") });
}

function missingDestinationIdentityError(target: string): FileOperationError {
  return new FileOperationError(
    "write",
    `Cannot publish to ${target}: the existing destination's identity cannot be established. Nothing was written`,
    target,
  );
}

function existingExpectation(
  identity: FileIdentity | undefined,
  nlink: number | undefined,
  target: string,
): PublishExpectation {
  if (identity === undefined) {
    throw missingDestinationIdentityError(target);
  }
  const base = {
    kind: "existing" as const,
    identity,
    nlink: nlink ?? identity.nlink,
  };
  const fs = syncFs();
  if (fs === undefined) return base;
  let resolved: string;
  try {
    resolved = resolvedTargetSync(fs, target);
  } catch (error) {
    return { ...base, indeterminate: errorMessage(error) };
  }
  const { parent } = splitResolvedHostPath(resolved);
  const parentPath = parent === "" ? "." : parent;
  let parentIdentity: FileIdentity | undefined;
  try {
    parentIdentity = identityFromStat(statExistingSync(fs, parentPath));
  } catch (error) {
    return {
      ...base,
      resolved,
      parent: parentPath,
      indeterminate: errorMessage(error),
    };
  }
  if (parentIdentity === undefined) {
    return {
      ...base,
      resolved,
      parent: parentPath,
      indeterminate: `cannot establish the identity of the destination's parent directory (${parentPath})`,
    };
  }
  return { ...base, resolved, parent: parentPath, parentIdentity };
}

/** Capture an existing destination's canonical binding at operation entry. */
export function captureExistingDestinationExpectation(
  target: string,
  identity: FileIdentity,
): PublishExpectation {
  return existingExpectation(identity, identity.nlink, target);
}

/**
 * Capture the destination's generation (or absence) and its canonical target
 * plus parent identity at a public operation's entry, before its first await.
 */
export function captureDestinationExpectation(
  target: string,
): PublishExpectation {
  const fs = syncFs();
  if (fs === undefined) return { kind: "absent" };
  let info: StatLike | undefined;
  try {
    info = statExistingSync(fs, target);
  } catch (error) {
    throw toWriteError(error, target);
  }
  if (info === undefined) return captureAbsentExpectation(target);
  return existingExpectation(identityFromStat(info), nlinkOf(info), target);
}

/**
 * One destination-equivalence key shared by batch coalescing and queued
 * saves. Existing destinations the publisher writes through (hard-linked,
 * nlink > 1) are the same file through any of their names, so they associate
 * by verified inode identity; absent and atomic-replacement destinations
 * associate by canonical path (target + parent) because a rename changes the
 * inode.
 */
export function destinationAssociationKey(
  expectation: PublishExpectation,
): string | undefined {
  if (expectation.indeterminate !== undefined) return undefined;
  if (expectation.kind === "existing") {
    const expectedLinks = expectation.nlink ?? expectation.identity.nlink;
    if (expectedLinks > 1) {
      return `inode:${String(expectation.identity.dev)}:${String(expectation.identity.ino)}`;
    }
    return expectation.resolved !== undefined
      ? `path:${expectation.resolved}`
      : undefined;
  }
  return expectation.resolved !== undefined
    ? `path:${expectation.resolved}`
    : undefined;
}

export function publicationExpectation(
  relation: TargetRelation,
  sourceIdentity: FileIdentity | undefined,
  target: string,
): PublishExpectation {
  if (relation.relation === "same") {
    const identity = sourceIdentity ?? relation.identity;
    const observed = relation.identity ?? sourceIdentity;
    return existingExpectation(identity, observed?.nlink, target);
  }
  if (
    (relation.relation === "different" || relation.relation === "changed") &&
    relation.exists
  ) {
    return existingExpectation(
      relation.identity,
      relation.identity?.nlink,
      target,
    );
  }
  return captureAbsentExpectation(target);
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
    `${target} changed before the save could be committed: it now has more hard links. Nothing was written`,
    target,
  );
}

function hardLinkRemovedError(target: string): FileOperationError {
  return new FileOperationError(
    "write",
    `${target} changed before the save could be committed: it no longer has hard links. Nothing was written`,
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

function expectedLinkCount(
  expectation: PublishExpectation,
): number | undefined {
  if (expectation.kind !== "existing") return undefined;
  return expectation.nlink ?? expectation.identity?.nlink;
}

function checkLinkCount(
  expected: number | undefined,
  current: number,
  target: string,
): void {
  if (expected === undefined || expected === current) return;
  if (current > expected) throw hardLinkRaceError(target);
  throw hardLinkRemovedError(target);
}

function indeterminateDestinationError(
  target: string,
  reason: string,
): FileOperationError {
  return new FileOperationError(
    "write",
    `Cannot publish to ${target}: its parent directory cannot be resolved (${reason}). Nothing was written`,
    target,
  );
}

function checkBindingExpectation(
  fs: SyncFs,
  expectation: PublishExpectation,
  resolved: string | undefined,
  target: string,
): void {
  if (expectation.indeterminate !== undefined) {
    throw indeterminateDestinationError(target, expectation.indeterminate);
  }
  if (resolved === undefined || expectation.resolved === undefined) return;
  if (resolved !== expectation.resolved) throw destinationChanged(target);
  if (expectation.parentIdentity === undefined) {
    throw indeterminateDestinationError(
      target,
      "the parent directory identity cannot be established",
    );
  }
  const parent =
    expectation.parent ?? splitResolvedHostPath(expectation.resolved).parent;
  const parentPath = parent === "" ? "." : parent;
  const currentParent = identityFromStat(statExistingSync(fs, parentPath));
  if (
    currentParent === undefined ||
    !sameFileIdentity(expectation.parentIdentity, currentParent)
  ) {
    throw destinationChanged(target);
  }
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
  const expectedIdentity: FileIdentity | undefined = expectation.identity;
  if (expectedIdentity === undefined) {
    throw missingDestinationIdentityError(target);
  }
  checkLinkCount(expectedLinkCount(expectation), nlinkOf(info), target);
  const current = identityFromStat(info);
  if (current === undefined || !sameFileVersion(expectedIdentity, current)) {
    throw destinationChanged(target);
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

function lstatExistingSync(
  fs: SyncFs,
  entriesPath: string,
): DirEntryLike | undefined {
  try {
    return fs.lstat(entriesPath);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** Canonicalize a missing leaf through its parent directory. */
function resolvedMissingTargetSync(fs: SyncFs, target: string): string {
  const { parent, leaf } = splitHostPath(target);
  if (leaf === "") {
    throw new FileOperationError(
      "write",
      `Cannot publish to ${target}: the destination path has no file name. Nothing was written`,
      target,
    );
  }
  const parentPath = parent === "" ? "." : parent;
  let realParent: string;
  try {
    realParent = fs.realpath(parentPath);
  } catch (error) {
    throw indeterminateDestinationError(target, errorMessage(error));
  }
  return joinHostPath(realParent, leaf);
}

function resolvedTargetSync(fs: SyncFs, target: string): string {
  try {
    return fs.realpath(target);
  } catch (error) {
    let link: { isSymbolicLink?: boolean };
    try {
      link = fs.lstat(target);
    } catch (statError) {
      if (isNotFound(statError) && isNotFound(error)) {
        return resolvedMissingTargetSync(fs, target);
      }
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

function ensureResolvedTargetSync(
  fs: SyncFs,
  target: string,
  resolved: string,
  expectation: PublishExpectation,
): void {
  if (resolvedTargetSync(fs, target) !== resolved) {
    throw destinationChanged(target);
  }
  checkBindingExpectation(fs, expectation, resolved, target);
}

/** Unlink the temp name only while it still names our regular temp inode. */
function removeOwnedTemp(
  fs: SyncFs,
  temp: string,
  ownedIdentity: FileIdentity,
): void {
  try {
    const entry = lstatExistingSync(fs, temp);
    if (
      entry === undefined ||
      entry.isSymbolicLink === true ||
      entry.isFile !== true
    ) {
      return;
    }
    const current = identityFromStat(entry);
    if (current !== undefined && sameFileIdentity(ownedIdentity, current)) {
      fs.unlink(temp);
    }
  } catch {
    // The temp file is already gone, replaced, or cannot be removed here.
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
  let ownedIdentity: FileIdentity | undefined;
  let created = false;
  try {
    fd = fs.openExclusive(temp, mode);
    created = true;
    ownedIdentity = identityFromStat(fs.fstat(fd));
    if (ownedIdentity === undefined) throw committedIdentityError(target);
    fs.write(fd, bytes);
    fs.fsync(fd);
    const writtenIdentity = identityFromStat(fs.fstat(fd));
    if (writtenIdentity === undefined) throw committedIdentityError(target);
    ownedIdentity = writtenIdentity;
    fs.close(fd);
    fd = undefined;
    // Verify the temp directory entry itself (never following a symlink) is
    // still the regular file the descriptor wrote before it can become the
    // destination; return the descriptor-derived identity.
    const tempEntry = lstatExistingSync(fs, temp);
    if (tempEntry === undefined) throw committedIdentityError(target);
    if (tempEntry.isSymbolicLink === true || tempEntry.isFile !== true) {
      // The pathname no longer names our regular file: do not delete another
      // owner's replacement during cleanup and never publish a symlink.
      created = false;
      throw destinationChanged(target);
    }
    const tempPathIdentity = identityFromStat(tempEntry);
    if (tempPathIdentity === undefined) throw committedIdentityError(target);
    if (!sameFileVersion(writtenIdentity, tempPathIdentity)) {
      // The pathname no longer names our file: do not delete another owner's
      // replacement during cleanup.
      created = false;
      throw destinationChanged(target);
    }
    // Revalidate the requested path and destination identity in the same
    // synchronous step immediately before the rename.
    ensureResolvedTargetSync(fs, target, resolved, expectation);
    const current = statExistingSync(fs, resolved);
    checkExpectation(expectation, current, target);
    if (current !== undefined && nlinkOf(current) > 1) {
      throw hardLinkRaceError(target);
    }
    const finalMode = current !== undefined ? modeOf(current) : mode;
    fs.chmod(temp, finalMode);
    if (expectation.kind === "absent") {
      // No-replace publication: link() fails EEXIST if the destination
      // appeared after the check, unlike rename() which would overwrite it.
      try {
        fs.link(temp, resolved);
      } catch (linkError) {
        if (isAlreadyExists(linkError)) throw destinationChanged(target);
        throw linkError;
      }
      removeOwnedTemp(fs, temp, writtenIdentity);
    } else {
      fs.rename(temp, resolved);
    }
    // The temp inode becomes the destination inode; never re-stat the path.
    return writtenIdentity;
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.close(fd);
      } catch {
        // The descriptor was already closed or never usable.
      }
    }
    if (created && ownedIdentity !== undefined) {
      removeOwnedTemp(fs, temp, ownedIdentity);
    }
    throw error;
  }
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
    const opened = identityFromStat(fs.fstat(fd));
    if (opened === undefined || !sameFileVersion(expected, opened)) {
      throw destinationChanged(target);
    }
    checkLinkCount(
      expectedLinkCount(expectation) ?? expected.nlink,
      opened.nlink,
      target,
    );
    // The descriptor must still be the destination the requested path names:
    // comparing only the resolved pathname misses a same-path replacement.
    ensureResolvedTargetSync(fs, target, resolved, expectation);
    const pathIdentity = identityFromStat(statExistingSync(fs, resolved));
    if (pathIdentity === undefined || !sameFileVersion(opened, pathIdentity)) {
      throw destinationChanged(target);
    }
    checkLinkCount(opened.nlink, pathIdentity.nlink, target);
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

/** Commit `bytes` to `target` synchronously (atomic rename or write-through). */
export function commitBytesSync(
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
    checkBindingExpectation(fs, expectation, undefined, target);
    const resolved = resolvedTargetSync(fs, target);
    checkBindingExpectation(fs, expectation, resolved, target);
    const info = statExistingSync(fs, resolved);
    checkExpectation(expectation, info, target);
    if (info !== undefined && nlinkOf(info) > 1) {
      // Hard links share one inode: rename would split them, so the bytes are
      // written through the verified inode (non-atomic by design).
      return writeThroughSync(fs, target, resolved, bytes, expectation, info);
    }
    const mode = info !== undefined ? modeOf(info) : NEW_FILE_MODE;
    return writeAtomicSync(fs, resolved, target, bytes, mode, expectation);
  } catch (error) {
    throw toWriteError(error, target);
  }
}

/** Publish bytes in place to an existing file (audio-file utilities). */
export async function publishExistingFile(
  target: string,
  bytes: Uint8Array,
  expectation: PublishExpectation,
): Promise<void> {
  if (expectation.kind !== "existing") {
    throw missingDestinationIdentityError(target);
  }
  commitBytesSync(target, bytes, expectation);
}
