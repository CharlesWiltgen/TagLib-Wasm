import { EnvironmentError } from "../errors/classes.ts";
import { detectRuntime, type RuntimeEnvironment } from "./detector.ts";
import { createBunIO } from "./platform-io-bun.ts";
import { createDenoIO } from "./platform-io-deno.ts";
import { createNodeIO } from "./platform-io-node.ts";

export type PlatformStat = {
  size: number;
  nlink?: number;
  mode?: number;
  dev?: number;
  ino?: number;
  mtimeMs?: number;
};

/** Normalize a runtime stat object to the PlatformIO numeric shape. */
export function toPlatformStat(info: {
  size: number;
  nlink?: number | bigint;
  mode?: number | bigint;
  dev?: number | bigint | null;
  ino?: number | bigint | null;
  mtimeMs?: number;
}): PlatformStat {
  const stat: PlatformStat = { size: info.size };
  if (info.nlink !== undefined) stat.nlink = Number(info.nlink);
  if (info.mode !== undefined) stat.mode = Number(info.mode);
  if (info.dev !== undefined && info.dev !== null) {
    stat.dev = Number(info.dev);
  }
  if (info.ino !== undefined && info.ino !== null) {
    stat.ino = Number(info.ino);
  }
  if (info.mtimeMs !== undefined) stat.mtimeMs = info.mtimeMs;
  return stat;
}

export type PlatformIO = {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  stat(path: string): Promise<PlatformStat>;
  /** Resolve a symlink destination to its real path, when supported. */
  realpath?(path: string): Promise<string>;
  /** Inspector for a path without following a final symlink. */
  lstat?(path: string): Promise<{ isSymbolicLink?: boolean }>;
  /**
   * Create a new file exclusively with `mode`, write `data`, fsync, close,
   * then apply the exact mode (the atomic-publication temp primitive).
   */
  writeTempFile?(path: string, data: Uint8Array, mode: number): Promise<void>;
  /**
   * Rewrite an existing file through a descriptor opened WITHOUT truncating:
   * fstat the descriptor, await `verify` (throw there to abort untouched),
   * then truncate and write through that same descriptor. Returns the
   * descriptor's post-write stat. Never re-opens the path after verification.
   */
  writeExistingVerified?(
    path: string,
    data: Uint8Array,
    verify: (stat: PlatformStat) => void | Promise<void>,
  ): Promise<PlatformStat>;
  readDir(
    path: string,
  ): AsyncGenerator<{ name: string; isDirectory: boolean; isFile: boolean }>;
  readPartial?: (
    path: string,
    headerSize: number,
    footerSize: number,
  ) => Promise<Uint8Array>;
  /** Replace `to` with `from` (atomic when the platform provides it). */
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
};

let platformIO: PlatformIO | undefined;

/**
 * Pure environment -> PlatformIO selection (taglib-2b4): each environment's
 * factory is chosen without sniffing, so the routing is testable with a
 * synthetic environment. Factories are lazy — nothing touches the runtime
 * until a method is called, so calling this under any runtime is safe.
 */
export function createPlatformIOFor(env: RuntimeEnvironment): PlatformIO {
  switch (env) {
    case "deno-wasi":
      return createDenoIO();
    case "bun-wasi":
      return createBunIO();
    case "node-wasi":
    case "node-emscripten":
      return createNodeIO();
    default:
      throw new EnvironmentError(
        env,
        "does not support filesystem operations",
        "filesystem access",
      );
  }
}

export function getPlatformIO(): PlatformIO {
  if (platformIO) return platformIO;

  platformIO = createPlatformIOFor(detectRuntime().environment);

  return platformIO;
}

/** @internal */
export function _setPlatformIOForTesting(io: PlatformIO): void {
  platformIO = io;
}

/** @internal */
export function _resetPlatformIO(): void {
  platformIO = undefined;
}
