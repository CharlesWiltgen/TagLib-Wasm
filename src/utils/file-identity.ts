/**
 * File generation identity and descriptor-read verification.
 *
 * Identity is captured from a stat snapshot (device + inode + size + mtime).
 * Source reads verify the opened descriptor against the captured generation,
 * never the pathname, so a symlink retargeted (and restored) while the read is
 * in flight cannot swap the recording.
 */

export type FileIdentity = {
  readonly dev: number;
  readonly ino: number;
  readonly nlink: number;
  readonly size: number;
  readonly mtimeMs: number;
};

export type FileStatSnapshot = {
  dev?: number | bigint | null;
  ino?: number | bigint | null;
  nlink?: number | bigint | null;
  size?: number | bigint | null;
  mtimeMs?: number | bigint | null;
  mtime?: Date | number | null;
};

const openedPathIdentities = new WeakMap<object, FileIdentity>();

/** Associate the generation a path open actually bound to its live handle. */
export function rememberOpenedPathIdentity(
  handle: object,
  identity: FileIdentity,
): void {
  openedPathIdentities.set(handle, identity);
}

/** The generation a path open verified for a handle, when one was captured. */
export function openedPathIdentity(handle: object): FileIdentity | undefined {
  return openedPathIdentities.get(handle);
}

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
export function identityFromStat(
  info: FileStatSnapshot | undefined,
): FileIdentity | undefined {
  if (info === undefined) return undefined;
  const ino = Number(info.ino);
  // ino 0 means the platform does not report identity (some Windows
  // filesystems); there is nothing to compare then.
  if (!Number.isFinite(ino) || ino === 0) return undefined;
  const dev =
    info.dev === undefined || info.dev === null ? 0 : Number(info.dev);
  if (!Number.isFinite(dev)) return undefined;
  const nlink =
    info.nlink === undefined || info.nlink === null ? 1 : Number(info.nlink);
  const size =
    info.size === undefined || info.size === null ? 0 : Number(info.size);
  const mtimeMs =
    typeof info.mtimeMs === "number"
      ? info.mtimeMs
      : typeof info.mtimeMs === "bigint"
        ? Number(info.mtimeMs)
        : info.mtime instanceof Date
          ? info.mtime.getTime()
          : typeof info.mtime === "number"
            ? info.mtime
            : 0;
  return {
    dev,
    ino,
    nlink: Number.isFinite(nlink) ? nlink : 1,
    size: Number.isFinite(size) ? size : 0,
    mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
  };
}

/** Whether two identities name the same file (inode). */
export function sameFileIdentity(
  a: FileIdentity | undefined,
  b: FileIdentity | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  return a.ino === b.ino && a.dev === b.dev;
}

/**
 * Whether two snapshots describe the same unchanged file: inode, size and
 * mtime must all agree. `nlink` is deliberately excluded — creating a hard
 * link changes the publication policy, not the file's contents.
 */
export function sameFileVersion(
  a: FileIdentity | undefined,
  b: FileIdentity | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  return sameFileIdentity(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs;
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
