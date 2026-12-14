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
      const s = (await D.stat(path)) as {
        size: number;
        nlink?: number;
        mode?: number;
        dev?: number | null;
        ino?: number | null;
        mtime?: Date | null;
      };
      const info: {
        size: number;
        nlink?: number;
        mode?: number;
        dev: number;
        ino: number;
        mtimeMs: number;
      } = {
        size: s.size,
        dev: typeof s.dev === "number" ? s.dev : 0,
        ino: typeof s.ino === "number" ? s.ino : 0,
        mtimeMs: s.mtime instanceof Date ? s.mtime.getTime() : 0,
      };
      if (typeof s.nlink === "number") info.nlink = s.nlink;
      if (typeof s.mode === "number") info.mode = s.mode;
      return info;
    },
    realpath: async (path) => {
      const deno = D as unknown as {
        realPath: (p: string) => Promise<string>;
      };
      return deno.realPath(path);
    },
    lstat: async (path) => {
      const deno = D as unknown as {
        lstat: (p: string) => Promise<{ isSymbolicLink?: boolean }>;
      };
      const s = await deno.lstat(path);
      return { isSymbolicLink: s.isSymbolicLink === true };
    },
    writeTempFile: async (path, data, mode) => {
      const file = await D.open(path, {
        write: true,
        createNew: true,
        mode,
      });
      try {
        let offset = 0;
        while (offset < data.length) {
          const wrote = await file.write(data.subarray(offset));
          if (wrote <= 0) throw new Error("Short write");
          offset += wrote;
        }
        await file.sync?.();
      } finally {
        await file.close();
      }
      const deno = D as unknown as {
        chmod?: (p: string, m: number) => Promise<void>;
      };
      await deno.chmod?.(path, mode);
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
    rename: (from, to) => D.rename(from, to),
    unlink: (path) => D.remove(path),
  };
}
