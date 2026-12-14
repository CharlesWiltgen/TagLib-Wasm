/**
 * Bun PlatformIO provider (taglib-xhie split).
 */

import { type PlatformIO, toPlatformStat } from "./platform-io.ts";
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
      const fs = await import("node:fs/promises");
      return toPlatformStat(await fs.stat(path));
    },
    realpath: async (path) => {
      const fs = await import("node:fs/promises");
      return fs.realpath(path);
    },
    lstat: async (path) => {
      const fs = await import("node:fs/promises");
      const s = await fs.lstat(path);
      return { isSymbolicLink: s.isSymbolicLink() };
    },
    writeTempFile: async (path, data, mode) => {
      const fs = await import("node:fs/promises");
      const handle = await fs.open(path, "wx", mode);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.chmod(path, mode);
    },
    writeExistingVerified: async (path, data, verify) => {
      const fs = await import("node:fs/promises");
      const handle = await fs.open(path, "r+");
      try {
        await verify(toPlatformStat(await handle.stat()));
        await handle.truncate(0);
        let offset = 0;
        while (offset < data.length) {
          const { bytesWritten } = await handle.write(
            data,
            offset,
            data.length - offset,
            offset,
          );
          if (bytesWritten <= 0) throw new Error("Short write");
          offset += bytesWritten;
        }
        return toPlatformStat(await handle.stat());
      } finally {
        await handle.close();
      }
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
    rename: async (from, to) => {
      const fs = await import("node:fs/promises");
      await fs.rename(from, to);
    },
    unlink: async (path) => {
      const fs = await import("node:fs/promises");
      await fs.unlink(path);
    },
  };
}
