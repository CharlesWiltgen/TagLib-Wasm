/**
 * Directory traversal logic for folder scanning.
 */

import { DEFAULT_AUDIO_EXTENSIONS, type FolderScanOptions } from "./types.ts";
import { fileError } from "../errors/file-error.ts";
import { getPlatformIO } from "../runtime/platform-io.ts";
import { resolveAbsolutePath } from "../utils/file.ts";
import { joinDisplayPath, joinHostPath } from "../utils/path.ts";

function extname(path: string): string {
  const lastDot = path.lastIndexOf(".");
  if (lastDot === -1 || lastDot === path.length - 1) return "";
  return path.slice(lastDot);
}

/** A file of a scan: where it is, and how the caller would write that. */
export interface ScanFile {
  readonly path: string;
  readonly displayPath: string;
}

async function* walkBoundDirectory(
  dir: ScanFile,
  options: FolderScanOptions,
): AsyncGenerator<ScanFile> {
  const { recursive = true, extensions = DEFAULT_AUDIO_EXTENSIONS } = options;
  try {
    for await (const entry of getPlatformIO().readDir(dir.path)) {
      const found = {
        path: joinHostPath(dir.path, entry.name),
        displayPath: joinDisplayPath(dir.displayPath, entry.name),
      };
      if (entry.isDirectory && recursive) {
        yield* walkBoundDirectory(found, options);
      } else if (entry.isFile) {
        const ext = extname(entry.name).toLowerCase();
        if (extensions.includes(ext)) yield found;
      }
    }
  } catch (error) {
    throw fileError(error, { operation: "scan", path: dir.displayPath });
  }
}

/**
 * Walk `path` for audio files. The root is bound to an absolute spelling at
 * call time (before the first await) and each yielded `path` is bound too, so
 * a cwd change while the walk is in flight cannot redirect discovery.
 */
export function walkDirectory(
  path: string,
  options: FolderScanOptions = {},
): AsyncGenerator<ScanFile> {
  const root = { path: resolveAbsolutePath(path), displayPath: path };
  return walkBoundDirectory(root, options);
}
