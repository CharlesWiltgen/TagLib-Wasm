/**
 * Deno PlatformIO provider (taglib-xhie split).
 */

import { type PlatformIO, toPlatformStat } from "./platform-io.ts";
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

type DenoStat = {
  size: number;
  nlink?: number;
  mode?: number;
  dev?: number | null;
  ino?: number | null;
  mtime?: Date | null;
  mtimeMs?: number;
};

function denoPlatformStat(s: DenoStat) {
  return toPlatformStat({
    size: s.size,
    ...(s.nlink !== undefined ? { nlink: s.nlink } : {}),
    ...(s.mode !== undefined ? { mode: s.mode } : {}),
    dev: s.dev ?? 0,
    ino: s.ino ?? 0,
    mtimeMs:
      typeof s.mtimeMs === "number"
        ? s.mtimeMs
        : s.mtime instanceof Date
          ? s.mtime.getTime()
          : 0,
  });
}

export function createDenoIO(): PlatformIO {
  const D = (globalThis as Record<string, unknown>).Deno as typeof Deno;
  return {
    readFile: (path) => D.readFile(path),
    writeFile: (path, data) => D.writeFile(path, data),
    stat: async (path) => denoPlatformStat(await D.stat(path)),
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
    writeExistingVerified: async (path, data, verify) => {
      const file = await D.open(path, { read: true, write: true });
      try {
        await verify(denoPlatformStat(await file.stat()));
        file.truncateSync(0);
        await file.seek(0, D.SeekMode.Start);
        let offset = 0;
        while (offset < data.length) {
          const wrote = await file.write(data.subarray(offset));
          if (wrote <= 0) throw new Error("Short write");
          offset += wrote;
        }
        return denoPlatformStat(await file.stat());
      } finally {
        await file.close();
      }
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
