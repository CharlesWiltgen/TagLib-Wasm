/**
 * Node PlatformIO provider (taglib-xhie split).
 */

import type { PlatformIO } from "./platform-io.ts";
import { readFullFile } from "./platform-io-partial.ts";

type NodeFs = typeof import("node:fs/promises");
type NodeBuffer = typeof import("node:buffer");
type NodeBufferCtor = NodeBuffer["Buffer"];

/** Node: seek-backed header/footer splice through fs.open. */
async function nodeReadPartial(
  fs: NodeFs,
  BufferCtor: NodeBufferCtor,
  path: string,
  headerSize: number,
  footerSize: number,
): Promise<Uint8Array> {
  const file = await fs.open(path, "r");
  try {
    const fileSize = (await file.stat()).size;
    const full = await readFullFile(
      async (p) => new Uint8Array(await fs.readFile(p)),
      path,
      headerSize,
      footerSize,
      fileSize,
    );
    if (full) return full;

    const actualHeader = Math.min(headerSize, fileSize);
    const header = BufferCtor.alloc(actualHeader);
    await file.read(header, 0, actualHeader, 0);

    const actualFooter = Math.min(footerSize, fileSize);
    const footerStart = fileSize - actualFooter;
    const footer = BufferCtor.alloc(actualFooter);
    await file.read(footer, 0, actualFooter, footerStart);

    const combined = new Uint8Array(actualHeader + actualFooter);
    combined.set(
      new Uint8Array(header.buffer, header.byteOffset, header.byteLength),
      0,
    );
    combined.set(
      new Uint8Array(footer.buffer, footer.byteOffset, footer.byteLength),
      actualHeader,
    );
    return combined;
  } finally {
    await file.close();
  }
}

export function createNodeIO(): PlatformIO {
  let fsCache: NodeFs | undefined;
  let bufCache: NodeBuffer | undefined;

  // Dynamic on purpose: node:fs must not enter the browser bundle graph.
  async function getFs(): Promise<NodeFs> {
    fsCache ??= await import("node:fs/promises");
    return fsCache;
  }
  async function getBuf(): Promise<NodeBuffer> {
    bufCache ??= await import("node:buffer");
    return bufCache;
  }

  return {
    readFile: async (path) => {
      const fs = await getFs();
      return new Uint8Array(await fs.readFile(path));
    },
    writeFile: async (path, data) => {
      const fs = await getFs();
      await fs.writeFile(path, data);
    },
    stat: async (path) => {
      const fs = await getFs();
      const s = await fs.stat(path);
      return {
        size: s.size,
        nlink: s.nlink,
        mode: s.mode,
        dev: Number(s.dev),
        ino: Number(s.ino),
        mtimeMs: s.mtimeMs,
      };
    },
    realpath: async (path) => {
      const fs = await getFs();
      return fs.realpath(path);
    },
    lstat: async (path) => {
      const fs = await getFs();
      const s = await fs.lstat(path);
      return { isSymbolicLink: s.isSymbolicLink() };
    },
    writeTempFile: async (path, data, mode) => {
      const fs = await getFs();
      const handle = await fs.open(path, "wx", mode);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.chmod(path, mode);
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
    readPartial: async (path, headerSize, footerSize) =>
      nodeReadPartial(
        await getFs(),
        (await getBuf()).Buffer,
        path,
        headerSize,
        footerSize,
      ),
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
