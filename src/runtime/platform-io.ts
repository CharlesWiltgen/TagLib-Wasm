import { EnvironmentError } from "../errors/classes.ts";
import { detectRuntime, type RuntimeEnvironment } from "./detector.ts";
import { createBunIO } from "./platform-io-bun.ts";
import { createDenoIO } from "./platform-io-deno.ts";
import { createNodeIO } from "./platform-io-node.ts";
import type { FileIdentity } from "../utils/file-identity.ts";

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

/** Bytes read from a verified descriptor and that descriptor's generation. */
export type FileReadResult = {
  readonly data: Uint8Array;
  readonly identity: FileIdentity | undefined;
};

/**
 * Partial descriptor read: the requested header/footer bytes and the total
 * file size from the SAME descriptor fstat that verified the bytes.
 */
export type PartialReadResult = FileReadResult & {
  readonly fileSize: number;
};

export type PlatformIO = {
  /**
   * Read a file through an opened descriptor. When `expectedIdentity` is
   * provided, the descriptor's fstat before and after the read must match it
   * (a mismatch throws FileIdentityChangedError). Without one, the read is
   * still descriptor-bound and refuses a mutation observed across the read.
   * The returned identity is the descriptor's generation.
   */
  readFile(
    path: string,
    expectedIdentity?: FileIdentity,
  ): Promise<FileReadResult>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  stat(path: string): Promise<PlatformStat>;
  readDir(
    path: string,
  ): AsyncGenerator<{ name: string; isDirectory: boolean; isFile: boolean }>;
  /** Descriptor-bound header/footer read, optionally identity-verified. */
  readPartial?: (
    path: string,
    headerSize: number,
    footerSize: number,
    expectedIdentity?: FileIdentity,
  ) => Promise<PartialReadResult>;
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
