import type { TagLibError } from "../errors/base.ts";
import { invalidArgument } from "../errors/argument-error.ts";
import {
  fileError,
  identityUnavailable,
  isFileNotFound,
  noFileSystem,
} from "../errors/file-error.ts";
import { getPlatformIO } from "../runtime/platform-io.ts";
import { isDeno } from "../runtime/detector.ts";
import { getNodeFsSync, nodeRealpathSync } from "./node-fs.ts";
import { isWindowsPlatform, joinHostPath, type PathPlatform } from "./path.ts";
import {
  identityFromStat,
  sameFileIdentity,
  sameFileVersion,
  verifyDescriptorAfter,
  verifyDescriptorBefore,
  type FileIdentity,
  type FileStatSnapshot,
} from "./file-identity.ts";

/** The current folder, needed for `path`. It can be gone. */
function currentCwd(path: string): string | undefined {
  const g = globalThis as { process?: { cwd?: () => string } };
  try {
    return isDeno() ? Deno.cwd() : g.process?.cwd?.();
  } catch (error) {
    throw fileError(error, { path });
  }
}

function cwdDriveOf(cwd: string | undefined): string | undefined {
  if (cwd === undefined) return undefined;
  const drive = /^([A-Za-z]):/.exec(cwd)?.[1];
  return drive === undefined ? undefined : drive.toUpperCase();
}

function unresolvableWindowsPath(path: string, reason: string): TagLibError {
  return invalidArgument(
    "path",
    `The relative path cannot be resolved, because ${reason}. Use a full path`,
    { path },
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
  if (typeof path !== "string") {
    throw invalidArgument("path", `The path is a string: got ${typeof path}`);
  }
  const windows = platform?.windows ?? isWindowsPlatform();
  if (!windows && path.startsWith("/")) return path;
  const cwd =
    platform !== undefined && "cwd" in platform
      ? platform.cwd
      : currentCwd(path);
  if (!windows) {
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
export type PathBinding<T> =
  | { readonly bound: T }
  | { readonly error: TagLibError };

/**
 * Synchronously bind a batch input, capturing an unresolvable path as a
 * per-input error instead of rejecting the whole batch. Callers must not
 * re-resolve a failed binding after an await.
 */
export function bindPathSafely<T>(input: T): PathBinding<T> {
  try {
    return { bound: bindPath(input) };
  } catch (cause) {
    return { error: fileError(cause, { operation: "open" }) };
  }
}

/** The content of a File or a part of one, which can be gone since it was chosen. */
export async function readBlob(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return new Uint8Array(await blob.arrayBuffer());
  } catch (error) {
    throw fileError(error, { operation: "read" });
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
    return { data: await readBlob(file), identity: undefined };
  }
  if (typeof file === "string") {
    try {
      return await getPlatformIO().readFile(file, expectedIdentity);
    } catch (error) {
      throw fileError(error, { operation: "read", path: file });
    }
  }

  throw invalidArgument(
    "file",
    `The file is a path, a Uint8Array, an ArrayBuffer or a File: got ${Object.prototype.toString.call(file)}`,
    { operation: "read" },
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
    throw fileError(error, { operation: "read", path });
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
  let identity: FileIdentity | undefined;
  try {
    identity = statIdentity(path);
  } catch (error) {
    throw fileError(error, { operation: "open", path });
  }
  if (identity === undefined) throw identityUnavailable(path, "open");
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
      throw fileError(error, { operation: "read", path });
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
      throw fileError(error, { operation: "read", path });
    } finally {
      file.close();
    }
  }
  const fs = getNodeFsSync() as unknown as NodeSyncReadFs | null;
  if (fs === null) {
    throw noFileSystem("read", undefined, path);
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
    throw fileError(error, { operation: "read", path });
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
  /** `error` says why. */
  | { readonly relation: "indeterminate"; readonly error: TagLibError };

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
    if (isFileNotFound(error)) return { exists: false };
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
      error: identityUnavailable(sourcePath, "save"),
    };
  }
  let probe: PathProbe;
  try {
    probe = probePath(targetPath);
  } catch (error) {
    return {
      relation: "indeterminate",
      error: fileError(error, { operation: "save", path: targetPath }),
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
      error: identityUnavailable(targetPath, "save"),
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
    throw noFileSystem("read", "It cannot read a part of a file");
  }

  try {
    return await io.readPartial(path, headerSize, footerSize, expectedIdentity);
  } catch (error) {
    throw fileError(error, { operation: "read", path });
  }
}
