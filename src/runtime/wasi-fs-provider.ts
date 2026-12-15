/**
 * @fileoverview Filesystem provider interface for runtime-agnostic WASI host
 *
 * Abstracts the file operations needed by WASI syscalls so that
 * Deno, Node.js, and Bun can all use seek-based I/O.
 */

import type { FileIdentity } from "../utils/file-identity.ts";

/** A host file descriptor opened for the guest, with both generations. */
export type OpenedFileIdentity = {
  readonly path: string;
  /** Descriptor generation sampled when the host opened it. */
  readonly identity?: FileIdentity;
  /** Descriptor generation sampled again after native load + projection. */
  readonly afterIdentity?: FileIdentity;
};

export type WasiFileHandle = {
  readSync(target: Uint8Array): number | null;
  writeSync(data: Uint8Array): number;
  seekSync(offset: number, whence: 0 | 1 | 2): number;
  truncateSync(size: number): void;
  close(): void;
  /** The live descriptor's current generation, when reportable. */
  identity(): FileIdentity | undefined;
};

export type WasiOpenOptions = {
  read: boolean;
  write: boolean;
  create?: boolean;
  truncate?: boolean;
};

export type FileSystemProvider = {
  openSync(path: string, options: WasiOpenOptions): WasiFileHandle;
  readFile(path: string): Promise<Uint8Array>;
  isNotFoundError(error: unknown): boolean;
};
