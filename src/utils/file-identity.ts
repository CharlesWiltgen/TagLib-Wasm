/**
 * File generation identity and descriptor-read verification.
 *
 * Identity is captured from a stat snapshot (device + inode + size + mtime).
 * Source reads verify the opened descriptor against the captured generation,
 * never the pathname, so a symlink retargeted (and restored) while the read is
 * in flight cannot swap the recording.
 */

export type FileIdentity = {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly nlink: number;
  readonly size: number;
  readonly mtimeMs: number;
  /** Exact nanosecond timestamp when the platform reports it (bigint stats). */
  readonly mtimeNs?: bigint;
};

export type FileStatSnapshot = {
  dev?: number | bigint | null;
  ino?: number | bigint | null;
  nlink?: number | bigint | null;
  size?: number | bigint | null;
  mtimeMs?: number | bigint | null;
  mtimeNs?: number | bigint | null;
  mtime?: Date | number | null;
};

/** A descriptor read that could not establish or preserve its identity. */
export class FileIdentityChangedError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = "FileIdentityChangedError";
  }
}

/** Normalize a platform stat snapshot into a comparable file identity. */
function identityNumber(value: number | bigint): number | bigint | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  return Number.isFinite(Number(value)) ? value : undefined;
}

function mtimeMilliseconds(info: FileStatSnapshot): number {
  if (info.mtimeNs !== undefined && info.mtimeNs !== null) {
    const ns = Number(info.mtimeNs);
    if (Number.isFinite(ns)) return ns / 1e6;
  }
  return typeof info.mtimeMs === "number"
    ? info.mtimeMs
    : typeof info.mtimeMs === "bigint"
      ? Number(info.mtimeMs)
      : info.mtime instanceof Date
        ? info.mtime.getTime()
        : typeof info.mtime === "number"
          ? info.mtime
          : 0;
}

export function identityFromStat(
  info: FileStatSnapshot | undefined,
): FileIdentity | undefined {
  if (info === undefined) return undefined;
  const ino =
    info.ino === undefined || info.ino === null
      ? undefined
      : identityNumber(info.ino);
  // ino 0 means the platform does not report identity (some Windows
  // filesystems); there is nothing to compare then. BigInt stats preserve
  // Windows' full 64-bit file IDs instead of rounding them to one double.
  if (ino === undefined || (typeof ino === "bigint" ? ino === 0n : ino === 0)) {
    return undefined;
  }
  const dev =
    info.dev === undefined || info.dev === null ? 0 : identityNumber(info.dev);
  if (dev === undefined) return undefined;
  const nlink =
    info.nlink === undefined || info.nlink === null ? 1 : Number(info.nlink);
  const size =
    info.size === undefined || info.size === null ? 0 : Number(info.size);
  const mtimeMs = mtimeMilliseconds(info);
  const mtimeNs = typeof info.mtimeNs === "bigint" ? info.mtimeNs : undefined;
  return {
    dev,
    ino,
    nlink: Number.isFinite(nlink) ? nlink : 1,
    size: Number.isFinite(size) ? size : 0,
    mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
    ...(mtimeNs !== undefined ? { mtimeNs } : {}),
  };
}

/** Whether two identities name the same file (inode). */
function sameIdentifier(a: number | bigint, b: number | bigint): boolean {
  if (typeof a === typeof b) return a === b;
  if (typeof a === "bigint" && typeof b === "number") {
    return Number(a) === b;
  }
  if (typeof a === "number" && typeof b === "bigint") {
    return Number(b) === a;
  }
  return false;
}

export function sameFileIdentity(
  a: FileIdentity | undefined,
  b: FileIdentity | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  return sameIdentifier(a.ino, b.ino) && sameIdentifier(a.dev, b.dev);
}

/**
 * Whether two snapshots describe the same unchanged file: inode, size and
 * mtime must all agree. `nlink` is deliberately excluded — creating a hard
 * link changes the publication policy, not the file's contents.
 */
function sameMtime(a: FileIdentity, b: FileIdentity): boolean {
  if (a.mtimeNs !== undefined && b.mtimeNs !== undefined) {
    return a.mtimeNs === b.mtimeNs;
  }
  if (a.mtimeNs !== undefined || b.mtimeNs !== undefined) {
    // Mixed bigint/number stats snapshots (for example a mocked path stat):
    // both representations agree at millisecond resolution.
    return Math.trunc(a.mtimeMs) === Math.trunc(b.mtimeMs);
  }
  return a.mtimeMs === b.mtimeMs;
}

export function sameFileVersion(
  a: FileIdentity | undefined,
  b: FileIdentity | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  return sameFileIdentity(a, b) && a.size === b.size && sameMtime(a, b);
}

/**
 * Verify a just-opened descriptor before reading it.
 *
 * A caller that captured a generation requires the descriptor to match it and
 * requires identity to exist at all ("identity cannot be established" refuses
 * rather than skipping verification). A caller with no captured generation
 * (general reads) only checks when both snapshots are available.
 */
export function verifyDescriptorBefore(
  path: string,
  expected: FileIdentity | undefined,
  before: FileIdentity | undefined,
): void {
  if (expected === undefined) return;
  if (before === undefined) {
    throw new FileIdentityChangedError(
      path,
      `cannot establish the opened descriptor's identity for ${path}`,
    );
  }
  if (!sameFileVersion(expected, before)) {
    throw new FileIdentityChangedError(
      path,
      `${path} changed since it was opened`,
    );
  }
}

/**
 * Verify the same descriptor after the read: a caller with a captured
 * generation requires the post-read snapshot to still match it; a general
 * read refuses a mutation observed across the read when both snapshots exist.
 */
export function verifyDescriptorAfter(
  path: string,
  expected: FileIdentity | undefined,
  before: FileIdentity | undefined,
  after: FileIdentity | undefined,
): void {
  if (expected !== undefined) {
    if (after === undefined) {
      throw new FileIdentityChangedError(
        path,
        `cannot establish the opened descriptor's identity for ${path}`,
      );
    }
    if (!sameFileVersion(expected, after)) {
      throw new FileIdentityChangedError(
        path,
        `${path} changed since it was opened`,
      );
    }
    return;
  }
  if (
    before !== undefined &&
    after !== undefined &&
    !sameFileVersion(before, after)
  ) {
    throw new FileIdentityChangedError(path, `${path} changed while reading`);
  }
}
