import { EnvironmentError, FileOperationError } from "../errors.ts";
import { getPlatformIO } from "../runtime/platform-io.ts";
import { isDeno } from "../runtime/detector.ts";
import { getNodeFsSync } from "./node-fs.ts";

function currentCwd(): string | undefined {
  if (isDeno()) return Deno.cwd();
  const g = globalThis as { process?: { cwd?: () => string } };
  return g.process?.cwd?.();
}

/** Whether the host path grammar is Windows (drive letters, backslashes). */
export function isWindowsPlatform(): boolean {
  if (isDeno()) return Deno.build.os === "windows";
  const g = globalThis as { process?: { platform?: string } };
  return g.process?.platform === "win32";
}

function isAbsolutePath(path: string, windows: boolean): boolean {
  if (!windows) return path.startsWith("/");
  return (
    /^[A-Za-z]:[\\/]/.test(path) ||
    path.startsWith("\\\\") ||
    path.startsWith("//")
  );
}

function joinCwd(cwd: string, path: string, windows: boolean): string {
  const separator = windows ? (cwd.includes("\\") ? "\\" : "/") : "/";
  if (cwd.endsWith("/") || (windows && cwd.endsWith("\\"))) {
    return `${cwd}${path}`;
  }
  return `${cwd}${separator}${path}`;
}

/**
 * Bind a path to an absolute spelling using the current cwd, without lexical
 * `..` collapsing or separator rewriting on POSIX: the filesystem resolves
 * traversal (including symlinked directories) and literal backslashes stay
 * filename bytes. A handle stores this at open so a later cwd change cannot
 * redirect source verification or publication to another file.
 */
export function resolveAbsolutePath(path: string): string {
  const windows = isWindowsPlatform();
  if (isAbsolutePath(path, windows)) return path;
  const cwd = currentCwd();
  if (cwd === undefined) return path;
  if (windows) {
    const driveRelative = /^([A-Za-z]):(.*)$/.exec(path);
    if (driveRelative !== null) {
      const cwdDrive = /^([A-Za-z]):/.exec(cwd)?.[1];
      if (cwdDrive?.toLowerCase() === driveRelative[1].toLowerCase()) {
        return joinCwd(cwd, driveRelative[2].replace(/^[\\/]+/, ""), windows);
      }
      // Drive-relative on another drive: let the filesystem resolve it rather
      // than treating it as a drive-absolute path.
      return path;
    }
  }
  return joinCwd(cwd, path, windows);
}

/**
 * Read a file's data from various sources.
 * Supports file paths (Node.js/Deno/Bun), buffers, and File objects (browser).
 */
export async function readFileData(
  file: string | Uint8Array | ArrayBuffer | File,
): Promise<Uint8Array> {
  if (file instanceof Uint8Array) return file;
  if (file instanceof ArrayBuffer) return new Uint8Array(file);
  if (typeof File !== "undefined" && file instanceof File) {
    return new Uint8Array(await file.arrayBuffer());
  }
  if (typeof file === "string") {
    try {
      return await getPlatformIO().readFile(file);
    } catch (error) {
      if (error instanceof EnvironmentError) throw error;
      throw new FileOperationError("read", (error as Error).message, file);
    }
  }

  const inputType = Object.prototype.toString.call(file);
  throw new FileOperationError(
    "read",
    `Invalid file input type: ${inputType}. Expected string path, Uint8Array, ArrayBuffer, or File object.`,
  );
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

/** A file's identity, version (size + mtime), and hard-link count. */
export type FileIdentity = {
  readonly dev: number;
  readonly ino: number;
  readonly nlink: number;
  readonly size: number;
  readonly mtimeMs: number;
};

type StatIdentity = {
  dev?: number | null;
  ino?: number | null;
  nlink?: number | null;
  size?: number | null;
  mtimeMs?: number | null;
  mtime?: Date | number | null;
};

type DenoStat = {
  statSync(path: string): unknown;
};

function mtimeMsOf(stat: StatIdentity): number {
  if (typeof stat.mtimeMs === "number") return stat.mtimeMs;
  if (stat.mtime instanceof Date) return stat.mtime.getTime();
  if (typeof stat.mtime === "number") return stat.mtime;
  return 0;
}

function statIdentity(path: string): FileIdentity | undefined {
  let stat: StatIdentity | undefined;
  if (isDeno()) {
    const deno = (globalThis as { Deno?: unknown }).Deno as DenoStat;
    stat = deno?.statSync(path) as StatIdentity;
  } else {
    stat = getNodeFsSync()?.statSync(path) as StatIdentity | undefined;
  }
  if (stat === undefined) return undefined;
  const ino = stat.ino;
  // ino 0 means the platform does not report identity (some Windows
  // filesystems); there is nothing to compare then.
  if (typeof ino !== "number" || ino === 0) return undefined;
  return {
    dev: stat.dev ?? 0,
    ino,
    nlink: typeof stat.nlink === "number" ? stat.nlink : 1,
    size: typeof stat.size === "number" ? stat.size : 0,
    mtimeMs: mtimeMsOf(stat),
  };
}

/** A path's identity, or undefined when the platform cannot report one. */
export function resolveFileIdentity(path: string): FileIdentity | undefined {
  try {
    return statIdentity(path);
  } catch {
    return undefined;
  }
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
    return typeof fs?.realpathSync === "function"
      ? fs.realpathSync(path)
      : undefined;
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
  if (
    sourceIdentity !== undefined &&
    identity !== undefined &&
    (sourceIsTarget || sameFileIdentity(sourceIdentity, identity))
  ) {
    return sameFileVersion(sourceIdentity, identity)
      ? { relation: "same", identity, exists: true }
      : { relation: "changed", identity, exists: true };
  }
  // Without a reportable identity the spelling is all there is; two different
  // spellings can never be PROVEN to name the same file.
  if (sourceIsTarget) {
    return identity !== undefined
      ? { relation: "same", identity, exists: true }
      : { relation: "same", exists: true };
  }
  return identity !== undefined
    ? { relation: "different", identity, exists: true }
    : { relation: "different", exists: true };
}

/** The one "source changed underneath the handle" error for full saves. */
export function changedSinceOpenedError(path: string): FileOperationError {
  return new FileOperationError(
    "write",
    `${path} changed since it was opened. Nothing was written`,
    path,
  );
}

/** Read partial file data (header and footer sections). */
export async function readPartialFileData(
  path: string,
  headerSize: number,
  footerSize: number,
): Promise<Uint8Array> {
  const io = getPlatformIO();
  if (!io.readPartial) {
    throw new EnvironmentError(
      "current runtime",
      "does not support partial file reading",
      "filesystem access with seek support",
    );
  }

  try {
    return await io.readPartial(path, headerSize, footerSize);
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    throw new FileOperationError("read", (error as Error).message, path);
  }
}
