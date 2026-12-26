/**
 * Node PlatformIO provider (taglib-xhie split).
 *
 * Every read opens a descriptor and fstats it before and after the bytes are
 * read. When the caller passes the captured generation, both snapshots must
 * match it — pathname checks cannot see a symlink retargeted and restored
 * while the read is in flight.
 */

import type { FileHandle as NodeFileHandle } from "node:fs/promises";
import type * as NodeFsPromises from "node:fs/promises";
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
  toPlatformStat,
} from "./platform-io.ts";

type NodeFs = typeof NodeFsPromises;

async function readExact(
  file: NodeFileHandle,
  position: number,
  length: number,
): Promise<Uint8Array> {
  const out = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(
      out,
      filled,
      length - filled,
      position + filled,
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return out;
}

async function readWhole(
  file: NodeFileHandle,
): Promise<Uint8Array<ArrayBuffer>> {
  const data = await file.readFile();
  return new Uint8Array(data);
}

async function withVerifiedDescriptor<T>(
  fs: NodeFs,
  path: string,
  expected: FileIdentity | undefined,
  run: (
    file: NodeFileHandle,
    stat: FileStatSnapshot,
    identity: FileIdentity | undefined,
  ) => Promise<T>,
): Promise<T> {
  const file = await fs.open(path, "r");
  try {
    const stat = (await file.stat({ bigint: true })) as FileStatSnapshot;
    const before = identityFromStat(stat);
    verifyDescriptorBefore(path, expected, before);
    const result = await run(file, stat, before);
    const after = identityFromStat(await file.stat({ bigint: true }));
    verifyDescriptorAfter(path, expected, before, after);
    return result;
  } finally {
    await file.close();
  }
}

export async function readFileVerifiedNode(
  fs: NodeFs,
  path: string,
  expected?: FileIdentity,
): Promise<FileReadResult> {
  return withVerifiedDescriptor(
    fs,
    path,
    expected,
    async (file, _stat, identity) => ({
      data: await readWhole(file),
      identity,
    }),
  );
}

export async function readPartialVerifiedNode(
  fs: NodeFs,
  path: string,
  headerSize: number,
  footerSize: number,
  expected?: FileIdentity,
): Promise<PartialReadResult> {
  return withVerifiedDescriptor(
    fs,
    path,
    expected,
    async (file, stat, identity) => {
      const fileSize = Number(stat.size ?? 0);
      const actualHeader = Math.min(headerSize, fileSize);
      const actualFooter = Math.min(footerSize, fileSize);
      const footerStart = Math.max(0, fileSize - actualFooter);
      if (footerStart <= actualHeader) {
        const all = await readWhole(file);
        return { data: all.slice(0, fileSize), fileSize, identity };
      }
      const header = await readExact(file, 0, actualHeader);
      const footer = await readExact(file, footerStart, actualFooter);
      const combined = new Uint8Array(actualHeader + actualFooter);
      combined.set(header, 0);
      combined.set(footer, actualHeader);
      return { data: combined, fileSize, identity };
    },
  );
}

export function createNodeIO(): PlatformIO {
  let fsCache: NodeFs | undefined;

  // Dynamic on purpose: node:fs must not enter the browser bundle graph.
  async function getFs(): Promise<NodeFs> {
    fsCache ??= await import("node:fs/promises");
    return fsCache;
  }

  return {
    readFile: async (path, expected) =>
      readFileVerifiedNode(await getFs(), path, expected),
    writeFile: async (path, data) => {
      const fs = await getFs();
      await fs.writeFile(path, data);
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
    readPartial: async (path, headerSize, footerSize, expected) =>
      readPartialVerifiedNode(
        await getFs(),
        path,
        headerSize,
        footerSize,
        expected,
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
