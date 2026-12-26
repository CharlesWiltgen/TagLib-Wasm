/**
 * Deno PlatformIO provider (taglib-xhie split).
 *
 * Reads bind to an opened descriptor and verify its fstat before and after the
 * read against the caller's captured generation.
 */

import {
  identityFromStat,
  verifyDescriptorAfter,
  verifyDescriptorBefore,
  type FileIdentity,
  type FileStatSnapshot,
} from "../utils/file-identity.ts";
import {
  type FileReadResult,
  type PartialReadResult,
  type PlatformIO,
  type PlatformStat,
  toPlatformStat,
} from "./platform-io.ts";

type DenoStat = {
  size: number;
  nlink?: number | null;
  mode?: number | null;
  dev?: number | null;
  ino?: number | null;
  mtime?: Date | null;
  mtimeMs?: number | null;
};

function denoPlatformStat(s: DenoStat): PlatformStat {
  return toPlatformStat({
    size: s.size,
    ...(typeof s.nlink === "number" ? { nlink: s.nlink } : {}),
    ...(typeof s.mode === "number" ? { mode: s.mode } : {}),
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

async function readAll(file: Deno.FsFile): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const chunk = new Uint8Array(64 * 1024);
    const n = await file.read(chunk);
    if (n === null || n === 0) break;
    chunks.push(chunk.subarray(0, n));
    total += n;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

async function readExact(
  D: typeof Deno,
  file: Deno.FsFile,
  position: number,
  length: number,
): Promise<Uint8Array> {
  await file.seek(position, D.SeekMode.Start);
  const out = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const n = await file.read(out.subarray(filled));
    if (n === null || n === 0) break;
    filled += n;
  }
  return out;
}

async function withVerifiedDescriptor<T>(
  D: typeof Deno,
  path: string,
  expected: FileIdentity | undefined,
  run: (
    file: Deno.FsFile,
    stat: FileStatSnapshot,
    identity: FileIdentity | undefined,
  ) => Promise<T>,
): Promise<T> {
  const file = await D.open(path, { read: true });
  try {
    const stat = denoPlatformStat(await file.stat());
    const before = identityFromStat(stat);
    verifyDescriptorBefore(path, expected, before);
    const result = await run(file, stat, before);
    const after = identityFromStat(denoPlatformStat(await file.stat()));
    verifyDescriptorAfter(path, expected, before, after);
    return result;
  } finally {
    file.close();
  }
}

async function readFileVerified(
  D: typeof Deno,
  path: string,
  expected?: FileIdentity,
): Promise<FileReadResult> {
  return await withVerifiedDescriptor(
    D,
    path,
    expected,
    async (file, _stat, identity) => ({
      data: await readAll(file),
      identity,
    }),
  );
}

async function readPartialVerified(
  D: typeof Deno,
  path: string,
  headerSize: number,
  footerSize: number,
  expected?: FileIdentity,
): Promise<PartialReadResult> {
  return await withVerifiedDescriptor(
    D,
    path,
    expected,
    async (file, stat, identity) => {
      const fileSize = Number(stat.size ?? 0);
      const actualHeader = Math.min(headerSize, fileSize);
      const actualFooter = Math.min(footerSize, fileSize);
      const footerStart = Math.max(0, fileSize - actualFooter);
      if (footerStart <= actualHeader) {
        const all = await readAll(file);
        return { data: all.slice(0, fileSize), fileSize, identity };
      }
      const header = await readExact(D, file, 0, actualHeader);
      const footer = await readExact(D, file, footerStart, actualFooter);
      const combined = new Uint8Array(actualHeader + actualFooter);
      combined.set(header, 0);
      combined.set(footer, actualHeader);
      return { data: combined, fileSize, identity };
    },
  );
}

export function createDenoIO(): PlatformIO {
  const D = (globalThis as Record<string, unknown>).Deno as typeof Deno;
  return {
    readFile: (path, expected) => readFileVerified(D, path, expected),
    writeFile: (path, data) => D.writeFile(path, data),
    stat: async (path) => denoPlatformStat(await D.stat(path)),
    async *readDir(path) {
      for await (const entry of D.readDir(path)) {
        yield {
          name: entry.name,
          isDirectory: entry.isDirectory,
          isFile: entry.isFile,
        };
      }
    },
    readPartial: (path, headerSize, footerSize, expected) =>
      readPartialVerified(D, path, headerSize, footerSize, expected),
    rename: (from, to) => D.rename(from, to),
    unlink: (path) => D.remove(path),
  };
}
