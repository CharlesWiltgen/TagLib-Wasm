/**
 * Deno PlatformIO provider (taglib-xhie split).
 */

import type { PlatformIO } from "./platform-io.ts";
import { readFullFile } from "./platform-io-partial.ts";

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

export function createDenoIO(): PlatformIO {
  const D = (globalThis as Record<string, unknown>).Deno as typeof Deno;
  return {
    readFile: (path) => D.readFile(path),
    writeFile: (path, data) => D.writeFile(path, data),
    stat: async (path) => {
      const s = await D.stat(path);
      return { size: s.size };
    },
    identity: async (path) => {
      // Device+inode: hard links and symlinks to one file share it. Deno's
      // `ino` is nullable, so fall back to the canonical spelling when the
      // platform cannot supply one.
      const s = await D.stat(path);
      if (s.ino !== null && s.ino !== undefined) {
        return `${s.dev}:${s.ino}`;
      }
      return `path:${await D.realPath(path)}`;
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
  };
}
