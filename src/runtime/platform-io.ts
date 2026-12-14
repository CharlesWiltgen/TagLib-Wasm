import { EnvironmentError } from "../errors/classes.ts";
import { detectRuntime, type RuntimeEnvironment } from "./detector.ts";
import { createBunIO } from "./platform-io-bun.ts";
import { createDenoIO } from "./platform-io-deno.ts";
import { createNodeIO } from "./platform-io-node.ts";

export type PlatformIO = {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  stat(path: string): Promise<{
    size: number;
    nlink?: number;
    mode?: number;
    dev?: number;
    ino?: number;
    mtimeMs?: number;
  }>;
  /** Resolve a symlink destination to its real path, when supported. */
  realpath?(path: string): Promise<string>;
  /** Inspector for a path without following a final symlink. */
  lstat?(path: string): Promise<{ isSymbolicLink?: boolean }>;
  /**
   * Create a new file exclusively with `mode`, write `data`, fsync, close,
   * then apply the exact mode (the atomic-publication temp primitive).
   */
  writeTempFile?(path: string, data: Uint8Array, mode: number): Promise<void>;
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
