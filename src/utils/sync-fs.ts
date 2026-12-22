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
import { getNodeFsSync, type NodeFsLike, nodeRealpathSync } from "./node-fs.ts";

/** A file open for writing. */
export type SyncFile = {
  identity(): FileIdentity | undefined;
  write(data: Uint8Array, at: number): void;
  truncate(size: number): void;
  /** Wait until the disk has what was written. Fails where it has no room for it. */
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
  /** The free bytes on the disk of `path`, or undefined where that cannot be told. */
  freeSpace(path: string): number | undefined;
};

type StatFs = (path: string) => {
  bavail: number | bigint;
  bsize: number | bigint;
};

function freeBytes(statfs: StatFs | undefined, path: string) {
  try {
    const disk = statfs?.(path);
    return disk && Number(disk.bavail) * Number(disk.bsize);
  } catch {
    return undefined;
  }
}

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

type NodeFs = NodeFsLike & {
  lstatSync(path: string): { isSymbolicLink(): boolean };
  openSync(path: string, flags: string): number;
  fstatSync(fd: number, options: { bigint: true }): FileStatSnapshot;
  ftruncateSync(fd: number, size: number): void;
  fsyncSync(fd: number): void;
  statfsSync?: StatFs;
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
  const fd = fs.openSync(path, flags);
  return {
    identity: () => identityFromStat(fs.fstatSync(fd, { bigint: true })),
    write: (data, at) =>
      writeAll(
        (part, done) => fs.writeSync(fd, part, 0, part.length, at + done),
        data,
      ),
    truncate: (size) => fs.ftruncateSync(fd, size),
    flush: () => fs.fsyncSync(fd),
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
    create: (path) => openNodeFile(fs, path, "wx"),
    unlink: (path) => fs.unlinkSync(path),
    freeSpace: (path) => freeBytes(fs.statfsSync, path),
  };
}

function openDenoFile(path: string, options: Deno.OpenOptions): SyncFile {
  const file = Deno.openSync(path, options);
  return {
    identity: () => identityFromStat(file.statSync()),
    write(data, at) {
      file.seekSync(at, Deno.SeekMode.Start);
      writeAll((part) => file.writeSync(part), data);
    },
    truncate: (size) => file.truncateSync(size),
    flush: () => file.syncSync(),
    close() {
      void file.close();
    },
  };
}

/** Deno tells it with --allow-sys. Without that it would ask the user, so it is not tried. */
function denoStatFs(): StatFs | undefined {
  const { state } = Deno.permissions.querySync({ name: "sys", kind: "statfs" });
  const fs = getNodeFsSync() as { statfsSync?: StatFs } | null;
  return state === "granted" ? fs?.statfsSync : undefined;
}

function denoSyncFs(): SyncFs {
  return {
    realpath: (path) => Deno.realPathSync(path),
    stat: (path) => Deno.statSync(path),
    isSymbolicLink: (path) => Deno.lstatSync(path).isSymlink,
    open: (path) => openDenoFile(path, { read: true, write: true }),
    create: (path) => openDenoFile(path, { write: true, createNew: true }),
    unlink: (path) => Deno.removeSync(path),
    freeSpace: (path) => freeBytes(denoStatFs(), path),
  };
}

/** The files of this environment, or undefined where it has none. */
export function syncFs(): SyncFs | undefined {
  return isDeno() ? denoSyncFs() : nodeSyncFs();
}
