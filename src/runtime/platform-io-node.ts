/**
 * Node PlatformIO provider (taglib-xhie split).
 */

import type { PlatformIO } from "./platform-io.ts";
import { copyRangeToTarget, readFullFile } from "./platform-io-partial.ts";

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

/** Node: append `[start, end)` of a source in bounded chunks. */
async function nodeCopyRange(
  fs: NodeFs,
  source: string,
  start: number,
  end: number,
  target: string,
): Promise<void> {
  const src = await fs.open(source, "r");
  const dst = await fs.open(target, "a");
  try {
    await copyRangeToTarget(
      async (position, buffer) => {
        const { bytesRead } = await src.read(
          buffer,
          0,
          buffer.length,
          position,
        );
        return bytesRead;
      },
      async (data) => {
        await dst.write(data);
      },
      start,
      end,
    );
  } finally {
    await src.close();
    await dst.close();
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
      return { size: s.size };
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
    appendFile: async (path, data) => {
      const fs = await getFs();
      await fs.appendFile(path, data);
    },
    copyRangeToFile: async (source, start, end, target) =>
      nodeCopyRange(await getFs(), source, start, end, target),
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
