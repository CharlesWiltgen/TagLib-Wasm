/**
 * @fileoverview Deno filesystem provider for WASI host
 *
 * Thin wrapper mapping Deno APIs to the FileSystemProvider interface.
 */

import type {
  FileSystemProvider,
  WasiFileHandle,
  WasiOpenOptions,
} from "./wasi-fs-provider.ts";
import { identityFromStat } from "../utils/file-identity.ts";

function wrapDenoFile(file: Deno.FsFile): WasiFileHandle {
  return {
    identity: () => identityFromStat(file.statSync()),
    readSync: (target) => file.readSync(target),
    writeSync: (data) => file.writeSync(data),
    seekSync: (offset, whence) => file.seekSync(offset, whence),
    truncateSync: (size) => file.truncateSync(size),
    close: () => void file.close(),
  };
}

export function createDenoFsProvider(): FileSystemProvider {
  return {
    openSync(path: string, options: WasiOpenOptions): WasiFileHandle {
      const file = Deno.openSync(path, options);
      try {
        const handle = wrapDenoFile(file);
        // Sample the descriptor at open so a failure here still closes it.
        handle.identity();
        return handle;
      } catch (error) {
        try {
          void file.close();
        } catch {
          // The descriptor was already closed or never usable.
        }
        throw error;
      }
    },
    readFile(path: string): Promise<Uint8Array> {
      return Deno.readFile(path);
    },
    isNotFoundError(error: unknown): boolean {
      return error instanceof Deno.errors.NotFound;
    },
  };
}
