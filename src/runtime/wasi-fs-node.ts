/**
 * @fileoverview Node.js/Bun filesystem provider for WASI host
 *
 * Uses node:fs with manual position tracking since Node lacks seekSync.
 * Bun implements node:fs faithfully, so this provider covers both.
 */

import type {
  FileSystemProvider,
  WasiFileHandle,
  WasiOpenOptions,
} from "./wasi-fs-provider.ts";
import { identityFromStat } from "../utils/file-identity.ts";

type NodeFs = typeof import("node:fs");

function mapOpenFlags(options: WasiOpenOptions): string {
  if (options.create && options.truncate) return "w+";
  if (options.create) return "a+";
  if (options.write) return "r+";
  return "r";
}

function createNodeFileHandle(fs: NodeFs, fd: number): WasiFileHandle {
  let position = 0;

  return {
    identity: () => identityFromStat(fs.fstatSync(fd, { bigint: true })),
    readSync(target: Uint8Array): number | null {
      const n = fs.readSync(fd, target, 0, target.length, position);
      if (n === 0) return null;
      position += n;
      return n;
    },
    writeSync(data: Uint8Array): number {
      const n = fs.writeSync(fd, data, 0, data.length, position);
      position += n;
      return n;
    },
    seekSync(offset: number, whence: 0 | 1 | 2): number {
      // Validate before mutating `position`: a rejected seek must leave the
      // cursor where it was (as Deno's `seekSync` does), or the negative
      // position would leak into the next `readSync` and throw
      // ERR_OUT_OF_RANGE from node:fs instead of the guest's EINVAL.
      let next = position;
      if (whence === 0) {
        next = offset;
      } else if (whence === 1) {
        next += offset;
      } else {
        const stat = fs.fstatSync(fd);
        next = stat.size + offset;
      }
      if (next < 0) {
        throw new RangeError(`Invalid seek position: ${next}`);
      }
      position = next;
      return position;
    },
    truncateSync(size: number): void {
      fs.ftruncateSync(fd, size);
    },
    close(): void {
      fs.closeSync(fd);
    },
  };
}

export async function createNodeFsProvider(): Promise<FileSystemProvider> {
  const fs = await import("node:fs");
  const fsp = await import("node:fs/promises");

  return {
    openSync(path: string, options: WasiOpenOptions): WasiFileHandle {
      const flags = mapOpenFlags(options);
      const fd = fs.openSync(path, flags);
      try {
        if (fs.fstatSync(fd).isDirectory()) {
          throw Object.assign(
            new Error(`EISDIR: is a directory, open '${path}'`),
            {
              code: "EISDIR",
            },
          );
        }
        return createNodeFileHandle(fs, fd);
      } catch (error) {
        try {
          fs.closeSync(fd);
        } catch {
          // The descriptor could not be closed here.
        }
        throw error;
      }
    },
    async readFile(path: string): Promise<Uint8Array> {
      return new Uint8Array(await fsp.readFile(path));
    },
  };
}
