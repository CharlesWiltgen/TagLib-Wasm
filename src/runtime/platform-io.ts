import { EnvironmentError } from "../errors/classes.ts";
import { detectRuntime, type RuntimeEnvironment } from "./detector.ts";
import { createBunIO } from "./platform-io-bun.ts";
import { createDenoIO } from "./platform-io-deno.ts";
import { createNodeIO } from "./platform-io-node.ts";

export type PlatformIO = {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  stat(path: string): Promise<{ size: number }>;
  /**
   * A canonical identity for an EXISTING path (symlinks and relative spellings
   * resolved). `saveToFile` uses it to decide whether a destination resolves
   * to the editing handle's source, so equivalent spellings settle in place
   * rather than routing through save-as.
   */
  identity?(path: string): Promise<string>;
  readDir(
    path: string,
  ): AsyncGenerator<{ name: string; isDirectory: boolean; isFile: boolean }>;
  readPartial?: (
    path: string,
    headerSize: number,
    footerSize: number,
  ) => Promise<Uint8Array>;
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
