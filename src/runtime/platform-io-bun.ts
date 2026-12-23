/**
 * Bun PlatformIO provider (taglib-xhie split).
 *
 * Bun implements node:fs faithfully, so reads share the Node descriptor-bound
 * verification path (open + fstat before/after read).
 */

import type * as NodeFsPromises from "node:fs/promises";
import { type PlatformIO, toPlatformStat } from "./platform-io.ts";
import {
  readFileVerifiedNode,
  readPartialVerifiedNode,
} from "./platform-io-node.ts";

type NodeFs = typeof NodeFsPromises;

type BunGlobal = {
  write(path: string, data: Uint8Array): Promise<number>;
};

export function createBunIO(): PlatformIO {
  const B = (globalThis as Record<string, unknown>).Bun as BunGlobal;

  // Dynamic on purpose: node:fs must not enter the browser bundle graph.
  async function getFs(): Promise<NodeFs> {
    return await import("node:fs/promises");
  }

  return {
    readFile: async (path, expected) => {
      const fs = await getFs();
      return await readFileVerifiedNode(fs, path, expected);
    },
    writeFile: async (path, data) => {
      await B.write(path, data);
    },
    stat: async (path) => {
      const fs = await getFs();
      return toPlatformStat(await fs.stat(path));
    },
    async *readDir(path) {
      const fs = await getFs();
      const entries = await fs.readdir(path, { withFileTypes: true });
      for (const entry of entries) {
        yield {
          name: entry.name,
          isDirectory: entry.isDirectory(),
          isFile: entry.isFile(),
        };
      }
    },
    readPartial: async (path, headerSize, footerSize, expected) => {
      const fs = await getFs();
      return await readPartialVerifiedNode(
        fs,
        path,
        headerSize,
        footerSize,
        expected,
      );
    },
    rename: async (from, to) => {
      const fs = await getFs();
      await fs.rename(from, to);
    },
    unlink: async (path) => {
      const fs = await getFs();
      await fs.unlink(path);
    },
  };
}
