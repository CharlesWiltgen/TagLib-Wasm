/**
 * Bun PlatformIO provider (taglib-xhie split).
 */

import type { PlatformIO } from "./platform-io.ts";
import { readFullFile } from "./platform-io-partial.ts";

type BunFile = {
  arrayBuffer(): Promise<ArrayBuffer>;
  size: number;
  /// Bun exposes lazy seek-backed ranges: `slice` reads nothing until asked.
  slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> };
};

type BunGlobal = {
  file(path: string): BunFile;
  write(path: string, data: Uint8Array): Promise<number>;
};

// Same contract as the Node and Deno providers (taglib-essc): files small
// enough to fit the two windows are read whole, larger ones are spliced from a
// header read and a footer read. Bun's Blob.slice is the seek — both ranges are
// lazy, so only the requested bytes cross from disk.
async function bunReadPartial(
  B: BunGlobal,
  path: string,
  headerSize: number,
  footerSize: number,
): Promise<Uint8Array> {
  const file = B.file(path);
  const fileSize = file.size;
  const full = await readFullFile(
    async (p) => new Uint8Array(await B.file(p).arrayBuffer()),
    path,
    headerSize,
    footerSize,
    fileSize,
  );
  if (full) return full;

  const actualHeader = Math.min(headerSize, fileSize);
  const header = new Uint8Array(
    await file.slice(0, actualHeader).arrayBuffer(),
  );
  const actualFooter = Math.min(footerSize, fileSize);
  const footerStart = fileSize - actualFooter;
  const footer = new Uint8Array(
    await file.slice(footerStart, fileSize).arrayBuffer(),
  );

  const combined = new Uint8Array(actualHeader + actualFooter);
  combined.set(header, 0);
  combined.set(footer, actualHeader);
  return combined;
}

export function createBunIO(): PlatformIO {
  const B = (globalThis as Record<string, unknown>).Bun as BunGlobal;
  return {
    readFile: async (path) => {
      return new Uint8Array(await B.file(path).arrayBuffer());
    },
    writeFile: async (path, data) => {
      await B.write(path, data);
    },
    stat: async (path) => {
      return { size: B.file(path).size };
    },
    identity: async (path) => {
      const fs = await import("node:fs/promises");
      // Device+inode: hard links and symlinks to one file share it. Bigint
      // stats keep 64-bit inode values exact (numeric Stats round them).
      const s = await fs.stat(path, { bigint: true });
      return `${s.dev}:${s.ino}`;
    },
    async *readDir(path) {
      // Dynamic on purpose: node:fs must not enter the browser bundle graph.
      const fs = await import("node:fs/promises");
      const entries = await fs.readdir(path, { withFileTypes: true });
      for (const entry of entries) {
        yield {
          name: entry.name,
          isDirectory: entry.isDirectory(),
          isFile: entry.isFile(),
        };
      }
    },
    readPartial: (path, headerSize, footerSize) =>
      bunReadPartial(B, path, headerSize, footerSize),
  };
}
