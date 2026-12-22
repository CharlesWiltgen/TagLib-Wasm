/**
 * The files of Node.js, Bun and Deno, written synchronously: no other code of the program
 * can run between the check of a file and the write into it.
 */
import { noFileSystem } from "../errors/file-error.ts";
import { isDeno } from "../runtime/detector.ts";
import {
  type FileIdentity,
  type FileStatSnapshot,
  identityFromStat,
} from "./file-identity.ts";
import {
  getNodeFsSync,
  type NodeFsLike,
  nodeRealpathSync,
  openNodeFd,
} from "./node-fs.ts";

/** A file open for writing. */
export type SyncFile = {
  identity(): FileIdentity | undefined;
  /** Read into `held`. Gives the part of it that the file has. */
  read(held: Uint8Array, at: number): Uint8Array;
  write(data: Uint8Array, at: number): void;
  truncate(size: number): void;
  /**
   * Wait until the disk has what was written, and fail where it does not take it. Returns
   * at once where the file system cannot tell.
   */
  flush(): void;
  close(): void;
};

export type SyncFs = {
  realpath(path: string): string;
  stat(path: string): FileStatSnapshot;
  isSymbolicLink(path: string): boolean;
  /** Open a file that is there. */
  open(path: string): SyncFile;
  /** Make a file, with the permissions that new files get. Fails where one is there. */
  create(path: string): SyncFile;
  unlink(path: string): void;
};

function writeAll(
  write: (part: Uint8Array, done: number) => number,
  data: Uint8Array,
): void {
  let done = 0;
  while (done < data.length) {
    const wrote = write(data.subarray(done), done);
    // ast-grep-ignore: one-error-maker
    if (wrote <= 0) throw new Error("Short write");
    done += wrote;
  }
}

/** What a file system answers that cannot flush: EINVAL, ENOTTY, ENOTSUP, ENOSYS. */
const CANNOT_FLUSH = ["EINVAL", "ENOTTY", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"];

/** The same in Deno, which states the number of the system: 45 on macOS, 95 on Linux. */
const CANNOT_FLUSH_IN_DENO = /\(os error (22|25|45|95)\)$/;

function flushWith(sync: () => void): void {
  try {
    sync();
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    if (CANNOT_FLUSH.includes(code ?? "")) return;
    if (CANNOT_FLUSH_IN_DENO.test(message)) return;
    throw error;
  }
}

function readAll(
  read: (part: Uint8Array, done: number) => number,
  held: Uint8Array,
): Uint8Array {
  let done = 0;
  while (done < held.length) {
    const got = read(held.subarray(done), done);
    if (got <= 0) break;
    done += got;
  }
  return held.subarray(0, done);
}

type NodeFs = NodeFsLike & {
  lstatSync(path: string): { isSymbolicLink(): boolean };
  openSync(path: string, flags: string): number;
  fstatSync(fd: number): { isDirectory(): boolean };
  fstatSync(fd: number, options: { bigint: true }): FileStatSnapshot;
  ftruncateSync(fd: number, size: number): void;
  fsyncSync(fd: number): void;
  readSync(
    fd: number,
    data: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): number;
  writeSync(
    fd: number,
    data: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): number;
  closeSync(fd: number): void;
  unlinkSync(path: string): void;
};

const NODE_METHODS = [
  "realpathSync",
  "lstatSync",
  "openSync",
  "fstatSync",
  "ftruncateSync",
  "fsyncSync",
  "readSync",
  "writeSync",
  "closeSync",
  "unlinkSync",
];

function hasNodeSyncFs(fs: NodeFsLike | null): fs is NodeFs {
  if (fs === null) return false;
  const methods: Record<string, unknown> = fs;
  return NODE_METHODS.every((name) => typeof methods[name] === "function");
}

function openNodeFile(fs: NodeFs, path: string, flags: string): SyncFile {
  const fd = openNodeFd(fs, path, flags);
  return {
    identity: () => identityFromStat(fs.fstatSync(fd, { bigint: true })),
    read: (held, at) =>
      readAll(
        (part, done) => fs.readSync(fd, part, 0, part.length, at + done),
        held,
      ),
    write: (data, at) =>
      writeAll(
        (part, done) => fs.writeSync(fd, part, 0, part.length, at + done),
        data,
      ),
    truncate: (size) => fs.ftruncateSync(fd, size),
    flush: () => flushWith(() => fs.fsyncSync(fd)),
    close: () => fs.closeSync(fd),
  };
}

function nodeSyncFs(): SyncFs | undefined {
  const fs = getNodeFsSync();
  if (!hasNodeSyncFs(fs)) return undefined;
  return {
    realpath(path) {
      const resolved = nodeRealpathSync(fs, path);
      if (resolved === undefined) {
        throw noFileSystem("write", "It cannot resolve real paths");
      }
      return resolved;
    },
    stat: (path) => fs.statSync(path, { bigint: true }) as FileStatSnapshot,
    isSymbolicLink: (path) => fs.lstatSync(path).isSymbolicLink(),
    open: (path) => openNodeFile(fs, path, "r+"),
    create: (path) => openNodeFile(fs, path, "wx+"),
    unlink: (path) => fs.unlinkSync(path),
  };
}

function openDenoFile(path: string, options: Deno.OpenOptions): SyncFile {
  const file = Deno.openSync(path, options);
  return {
    identity: () => identityFromStat(file.statSync()),
    read(held, at) {
      file.seekSync(at, Deno.SeekMode.Start);
      return readAll((part) => file.readSync(part) ?? 0, held);
    },
    write(data, at) {
      file.seekSync(at, Deno.SeekMode.Start);
      writeAll((part) => file.writeSync(part), data);
    },
    truncate: (size) => file.truncateSync(size),
    flush: () => flushWith(() => file.syncSync()),
    close() {
      void file.close();
    },
  };
}

function denoSyncFs(): SyncFs {
  return {
    realpath: (path) => Deno.realPathSync(path),
    stat: (path) => Deno.statSync(path),
    isSymbolicLink: (path) => Deno.lstatSync(path).isSymlink,
    open: (path) => openDenoFile(path, { read: true, write: true }),
    create: (path) =>
      openDenoFile(path, { read: true, write: true, createNew: true }),
    unlink: (path) => Deno.removeSync(path),
  };
}

/** The files of this environment, or undefined where it has none. */
export function syncFs(): SyncFs | undefined {
  return isDeno() ? denoSyncFs() : nodeSyncFs();
}
