import { EnvironmentError, FileOperationError } from "../errors.ts";
import { getPlatformIO } from "../runtime/platform-io.ts";
import { isDeno } from "../runtime/detector.ts";
import { getNodeFsSync, nodeRealpathSync } from "./node-fs.ts";
import { isWindowsPlatform, joinHostPath, type PathPlatform } from "./path.ts";
import {
  FileIdentityChangedError,
  identityFromStat,
  sameFileIdentity,
  sameFileVersion,
  verifyDescriptorAfter,
  verifyDescriptorBefore,
  type FileIdentity,
  type FileStatSnapshot,
} from "./file-identity.ts";

function currentCwd(): string | undefined {
  if (isDeno()) return Deno.cwd();
  const g = globalThis as { process?: { cwd?: () => string } };
  return g.process?.cwd?.();
}

function cwdDriveOf(cwd: string | undefined): string | undefined {
  if (cwd === undefined) return undefined;
  const drive = /^([A-Za-z]):/.exec(cwd)?.[1];
  return drive === undefined ? undefined : drive.toUpperCase();
}

function unresolvableWindowsPath(
  path: string,
  reason: string,
): FileOperationError {
  return new FileOperationError(
    "read",
    `Cannot bind relative path: ${reason}. Use a fully qualified path`,
    path,
  );
}

/**
 * Bind a path to an absolute spelling using the current cwd, without lexical
 * `..` collapsing or separator rewriting on POSIX: the filesystem resolves
 * traversal (including symlinked directories) and literal backslashes stay
 * filename bytes. On Windows every host-path form is bound to a fully
 * qualified drive path before it can become a WASI virtual path: a rooted
 * path such as `/music/song.mp3` belongs to the CURRENT drive (not a drive
 * named "music"), and `C:foo.mp3` is relative to that drive's current
 * directory. Drive-relative forms whose drive differs from cwd cannot be
 * resolved without the host filesystem, so they are rejected rather than left
 * unbound across an await. A handle stores this at open so a later cwd change
 * cannot redirect source verification or publication to another file.
 */
export function resolveAbsolutePath(
  path: string,
  platform?: PathPlatform,
): string {
  const windows = platform?.windows ?? isWindowsPlatform();
  const cwd =
    platform !== undefined && "cwd" in platform ? platform.cwd : currentCwd();
  if (!windows) {
    if (path.startsWith("/")) return path;
    if (cwd === undefined) return path;
    return joinHostPath(cwd, path, platform);
  }
  // Drive-absolute (`C:\foo`, `C:/foo`) is already fully qualified.
  if (/^[A-Za-z]:[\\/]/.test(path)) return path;
  // UNC paths are rejected by the WASI path converter; leave the shape intact.
  if (path.startsWith("\\\\") || path.startsWith("//")) return path;
  // Rooted without a drive (`\foo` or `/foo`): rooted on the current drive.
  if (path.startsWith("\\") || path.startsWith("/")) {
    const drive = cwdDriveOf(cwd);
    if (drive === undefined) {
      throw unresolvableWindowsPath(
        path,
        "the current directory has no drive to anchor a rooted path",
      );
    }
    return `${drive}:${path}`;
  }
  const driveRelative = /^([A-Za-z]):(.*)$/.exec(path);
  if (driveRelative !== null) {
    const drive = driveRelative[1].toUpperCase();
    const cwdDrive = cwdDriveOf(cwd);
    if (cwd === undefined || cwdDrive === undefined) {
      throw unresolvableWindowsPath(
        path,
        `there is no current directory for drive ${drive}:`,
      );
    }
    if (cwdDrive !== drive) {
      throw unresolvableWindowsPath(
        path,
        `the path is on drive ${drive}: but the current directory is on drive ${cwdDrive}:`,
      );
    }
    const rest = driveRelative[2].replace(/^[\\/]+/, "");
    return rest === "" ? cwd : joinHostPath(cwd, rest, platform);
  }
  if (cwd === undefined) {
    throw unresolvableWindowsPath(
      path,
      "there is no current directory to resolve a relative path",
    );
  }
  return joinHostPath(cwd, path, platform);
}

/** Bind a string filesystem argument at a public operation's entry. */
export function bindPath<T>(input: T): T {
  return (typeof input === "string" ? resolveAbsolutePath(input) : input) as T;
}

/** Result of binding one batch input without letting a throw escape the map. */
export type PathBinding<T> = { readonly bound: T } | { readonly error: Error };

/**
 * Synchronously bind a batch input, capturing an unresolvable path as a
 * per-input error instead of rejecting the whole batch. Callers must not
 * re-resolve a failed binding after an await.
 */
export function bindPathSafely<T>(input: T): PathBinding<T> {
  try {
    return { bound: bindPath(input) };
  } catch (cause) {
    return {
      error: cause instanceof Error ? cause : new Error(String(cause)),
    };
  }
}

/** Bytes acquired from a path descriptor together with its generation. */
export type FileDataAcquisition = {
  readonly data: Uint8Array;
  readonly identity: FileIdentity | undefined;
};

/**
 * Acquire bytes and their descriptor identity as one result. For path inputs
 * the open descriptor's verified fstat supplies the identity; non-path
 * inputs have no filesystem identity.
 */
export async function readFileAcquisition(
  file: string | Uint8Array | ArrayBuffer | File,
  expectedIdentity?: FileIdentity,
): Promise<FileDataAcquisition> {
  if (file instanceof Uint8Array) return { data: file, identity: undefined };
  if (file instanceof ArrayBuffer) {
    return { data: new Uint8Array(file), identity: undefined };
  }
  if (typeof File !== "undefined" && file instanceof File) {
    return {
      data: new Uint8Array(await file.arrayBuffer()),
      identity: undefined,
    };
  }
  if (typeof file === "string") {
    try {
      return await getPlatformIO().readFile(file, expectedIdentity);
    } catch (error) {
      if (error instanceof EnvironmentError) throw error;
      if (error instanceof FileIdentityChangedError) throw error;
      throw new FileOperationError("read", (error as Error).message, file);
    }
  }

  const inputType = Object.prototype.toString.call(file);
  throw new FileOperationError(
    "read",
    `Invalid file input type: ${inputType}. Expected string path, Uint8Array, ArrayBuffer, or File object.`,
  );
}

/**
 * Read a file's data from various sources.
 * Supports file paths (Node.js/Deno/Bun), buffers, and File objects (browser).
 */
export async function readFileData(
  file: string | Uint8Array | ArrayBuffer | File,
  expectedIdentity?: FileIdentity,
): Promise<Uint8Array> {
  return (await readFileAcquisition(file, expectedIdentity)).data;
}

/** Get the size of a file without reading its contents. */
export async function getFileSize(path: string): Promise<number> {
  try {
    const s = await getPlatformIO().stat(path);
    return s.size;
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    throw new FileOperationError("stat", (error as Error).message, path);
  }
}

type DenoStat = {
  statSync(path: string): unknown;
};

function statIdentity(path: string): FileIdentity | undefined {
  let stat: unknown;
  if (isDeno()) {
    const deno = (globalThis as { Deno?: unknown }).Deno as DenoStat;
    stat = deno?.statSync(path);
  } else {
    stat = getNodeFsSync()?.statSync(path, { bigint: true });
  }
  return stat === undefined
    ? undefined
    : identityFromStat(stat as FileStatSnapshot);
}

/** A path's identity, or undefined when the platform cannot report one. */
export function resolveFileIdentity(path: string): FileIdentity | undefined {
  try {
    return statIdentity(path);
  } catch {
    return undefined;
  }
}

/** Capture a path's identity, refusing when the platform cannot report one. */
export function requireFileIdentity(path: string): FileIdentity {
  const identity = resolveFileIdentity(path);
  if (identity === undefined) {
    throw new FileOperationError(
      "read",
      `Cannot establish the file identity for ${path}`,
      path,
    );
  }
  return identity;
}

type DenoSyncFile = {
  statSync(): unknown;
  readSync(target: Uint8Array): number | null;
  close(): void;
};

type NodeSyncReadFs = {
  openSync(path: string, flags: string): number;
  fstatSync(fd: number, options?: unknown): unknown;
  readFileSync(fd: number): Uint8Array;
  closeSync(fd: number): void;
};

function concatChunks(
  chunks: readonly Uint8Array[],
  total: number,
): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * Synchronous source read bound to an opened descriptor. Used by path-mode
 * getFileBuffer(), which cannot await the async PlatformIO; fstat runs before
 * and after the read and both snapshots must match the captured generation.
 */
export function readFileIdentitySync(
  path: string,
  expected: FileIdentity,
): Uint8Array {
  if (isDeno()) {
    const deno = (globalThis as { Deno?: unknown }).Deno as {
      openSync(path: string, options: { read: boolean }): DenoSyncFile;
    };
    let file: DenoSyncFile;
    try {
      file = deno.openSync(path, { read: true });
    } catch (error) {
      throw new FileOperationError("read", (error as Error).message, path);
    }
    try {
      const before = identityFromStat(file.statSync() as FileStatSnapshot);
      verifyDescriptorBefore(path, expected, before);
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const chunk = new Uint8Array(64 * 1024);
        const n = file.readSync(chunk);
        if (n === null || n === 0) break;
        chunks.push(chunk.subarray(0, n));
        total += n;
      }
      const after = identityFromStat(file.statSync() as FileStatSnapshot);
      verifyDescriptorAfter(path, expected, before, after);
      return concatChunks(chunks, total);
    } catch (error) {
      if (error instanceof FileIdentityChangedError) throw error;
      throw new FileOperationError("read", (error as Error).message, path);
    } finally {
      file.close();
    }
  }
  const fs = getNodeFsSync() as unknown as NodeSyncReadFs | null;
  if (fs === null) {
    throw new FileOperationError(
      "read",
      "node:fs is unavailable in this runtime: cannot read file data from disk",
      path,
    );
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(path, "r");
    const before = identityFromStat(
      fs.fstatSync(fd, { bigint: true }) as FileStatSnapshot,
    );
    verifyDescriptorBefore(path, expected, before);
    const data = fs.readFileSync(fd);
    const after = identityFromStat(
      fs.fstatSync(fd, { bigint: true }) as FileStatSnapshot,
    );
    verifyDescriptorAfter(path, expected, before, after);
    return new Uint8Array(data);
  } catch (error) {
    if (error instanceof FileIdentityChangedError) throw error;
    throw new FileOperationError("read", (error as Error).message, path);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // The descriptor was already closed.
      }
    }
  }
}

/** A path's canonical location (symlinks resolved), or undefined. */
export function resolveRealPath(path: string): string | undefined {
  try {
    if (isDeno()) {
      const deno = (globalThis as { Deno?: unknown }).Deno as {
        realPathSync?: (p: string) => string;
      };
      return deno?.realPathSync?.(path);
    }
    const fs = getNodeFsSync();
    return fs === null ? undefined : nodeRealpathSync(fs, path);
  } catch {
    return undefined;
  }
}

function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  const ra = resolveRealPath(a);
  const rb = resolveRealPath(b);
  return ra !== undefined && rb !== undefined && ra === rb;
}

/**
 * How a save destination relates to the file the handle was opened from.
 *
 * A string compare is not identity: `"./x"`, a symlink alias and a hard link
 * all reach the same bytes, and a path that used to name the source can be
 * replaced underneath it. The relation is resolved from the identity captured
 * at open, so "same" means the same inode, not the same spelling. A target
 * that still names the source but no longer has its open-time version is
 * "changed" — never treated as a save-as destination.
 *
 * A missing target is "different" (a save-as may create it). A stat failure
 * that is not "missing" is "indeterminate": guessing there could overwrite the
 * source while the live handle keeps the old inode's offsets.
 */
export type TargetRelation =
  | {
      readonly relation: "same";
      readonly identity?: FileIdentity;
      exists: true;
    }
  | {
      readonly relation: "changed";
      readonly identity?: FileIdentity;
      exists: boolean;
    }
  | {
      readonly relation: "different";
      readonly identity?: FileIdentity;
      exists: boolean;
    }
  | { readonly relation: "indeterminate"; readonly reason: string };

function isNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ENOENT") return true;
  return (
    error instanceof Error &&
    (error.name === "NotFound" || error.name === "NotFoundError")
  );
}

type PathProbe =
  | { readonly exists: false }
  | { readonly exists: true; readonly identity?: FileIdentity };

function probePath(path: string): PathProbe {
  try {
    const identity = statIdentity(path);
    return identity !== undefined
      ? { exists: true, identity }
      : { exists: true };
  } catch (error) {
    if (isNotFound(error)) return { exists: false };
    throw error;
  }
}

export function resolveTargetRelation(
  sourcePath: string | undefined,
  sourceIdentity: FileIdentity | undefined,
  targetPath: string,
): TargetRelation {
  // A path source with no captured generation cannot be proven to be the
  // destination — or proven distinct from it. Refuse rather than adopt the
  // current pathname's identity.
  if (sourcePath !== undefined && sourceIdentity === undefined) {
    return {
      relation: "indeterminate",
      reason: `cannot establish the file identity for ${sourcePath}`,
    };
  }
  let probe: PathProbe;
  try {
    probe = probePath(targetPath);
  } catch (error) {
    return {
      relation: "indeterminate",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const sourceIsTarget =
    sourcePath !== undefined &&
    (sourcePath === targetPath || samePath(sourcePath, targetPath));
  if (!probe.exists) {
    // A missing path that still names the source is a disappeared source, not
    // a save-as destination: both backends reject it the same way.
    return sourceIsTarget
      ? { relation: "changed", exists: false }
      : { relation: "different", exists: false };
  }
  const identity = probe.identity;
  if (identity === undefined) {
    // An existing destination without a reportable identity cannot be
    // verified against a later replacement: refuse instead of guessing.
    return {
      relation: "indeterminate",
      reason: `cannot establish the file identity for ${targetPath}`,
    };
  }
  if (
    sourceIdentity !== undefined &&
    (sourceIsTarget || sameFileIdentity(sourceIdentity, identity))
  ) {
    return sameFileVersion(sourceIdentity, identity)
      ? { relation: "same", identity, exists: true }
      : { relation: "changed", identity, exists: true };
  }
  if (sourceIsTarget) {
    return { relation: "same", identity, exists: true };
  }
  return { relation: "different", identity, exists: true };
}

/** The one "source changed underneath the handle" error for full saves. */
export function changedSinceOpenedError(path: string): FileOperationError {
  return new FileOperationError(
    "write",
    `${path} changed since it was opened. Nothing was written`,
    path,
  );
}

/** Header/footer bytes and total size from the same verified descriptor. */
export type PartialFileAcquisition = {
  readonly data: Uint8Array;
  readonly fileSize: number;
  readonly identity: FileIdentity | undefined;
};

/** Acquire partial windows, total length and identity from one descriptor. */
export async function readPartialFileAcquisition(
  path: string,
  headerSize: number,
  footerSize: number,
  expectedIdentity?: FileIdentity,
): Promise<PartialFileAcquisition> {
  const io = getPlatformIO();
  if (!io.readPartial) {
    throw new EnvironmentError(
      "current runtime",
      "does not support partial file reading",
      "filesystem access with seek support",
    );
  }

  try {
    return await io.readPartial(path, headerSize, footerSize, expectedIdentity);
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    if (error instanceof FileIdentityChangedError) throw error;
    throw new FileOperationError("read", (error as Error).message, path);
  }
}
