/**
 * Deno PlatformIO provider (taglib-xhie split).
 */

import type { PlatformIO } from "./platform-io.ts";
import { copyRangeToTarget, readFullFile } from "./platform-io-partial.ts";

/** Deno: seek-backed header/footer splice. */
async function denoReadPartial(
  D: typeof Deno,
  path: string,
  headerSize: number,
  footerSize: number,
): Promise<Uint8Array> {
  const file = await D.open(path, { read: true });
  try {
    const fileSize = (await file.stat()).size;
    const full = await readFullFile(
      (p) => D.readFile(p),
      path,
      headerSize,
      footerSize,
      fileSize,
    );
    if (full) return full;

    const actualHeader = Math.min(headerSize, fileSize);
    const header = new Uint8Array(actualHeader);
    await file.read(header);

    const actualFooter = Math.min(footerSize, fileSize);
    const footerStart = fileSize - actualFooter;
    await file.seek(footerStart, D.SeekMode.Start);
    const footer = new Uint8Array(actualFooter);
    await file.read(footer);

    const combined = new Uint8Array(actualHeader + actualFooter);
    combined.set(header, 0);
    combined.set(footer, actualHeader);
    return combined;
  } finally {
    void file.close();
  }
}

/** Deno: append `[start, end)` of a source in bounded chunks. */
async function denoCopyRange(
  D: typeof Deno,
  source: string,
  start: number,
  end: number,
  target: string,
): Promise<void> {
  const src = await D.open(source, { read: true });
  const dst = await D.open(target, { append: true, create: true });
  try {
    await copyRangeToTarget(
      async (position, buffer) => {
        await src.seek(position, D.SeekMode.Start);
        return await src.read(buffer);
      },
      async (data) => {
        await dst.write(data);
      },
      start,
      end,
    );
  } finally {
    void src.close();
    void dst.close();
  }
}

export function createDenoIO(): PlatformIO {
  const D = (globalThis as Record<string, unknown>).Deno as typeof Deno;
  return {
    readFile: (path) => D.readFile(path),
    writeFile: (path, data) => D.writeFile(path, data),
    stat: async (path) => {
      const s = await D.stat(path);
      return { size: s.size };
    },
    async *readDir(path) {
      for await (const entry of D.readDir(path)) {
        yield {
          name: entry.name,
          isDirectory: entry.isDirectory,
          isFile: entry.isFile,
        };
      }
    },
    readPartial: (path, headerSize, footerSize) =>
      denoReadPartial(D, path, headerSize, footerSize),
    appendFile: async (path, data) => {
      const file = await D.open(path, { append: true, create: true });
      try {
        await file.write(data);
      } finally {
        void file.close();
      }
    },
    copyRangeToFile: (source, start, end, target) =>
      denoCopyRange(D, source, start, end, target),
    rename: (from, to) => D.rename(from, to),
    unlink: (path) => D.remove(path),
  };
}
