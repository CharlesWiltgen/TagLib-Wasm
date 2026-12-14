/**
 * Directory traversal logic for folder scanning.
 */

import { DEFAULT_AUDIO_EXTENSIONS, type FolderScanOptions } from "./types.ts";
import { getPlatformIO } from "../runtime/platform-io.ts";
import { resolveAbsolutePath } from "../utils/file.ts";
import { joinHostPath } from "../utils/path.ts";

function extname(path: string): string {
  const lastDot = path.lastIndexOf(".");
  if (lastDot === -1 || lastDot === path.length - 1) return "";
  return path.slice(lastDot);
}

async function* walkBoundDirectory(
  boundDir: string,
  relativeDir: string,
  options: FolderScanOptions,
): AsyncGenerator<{ path: string; relativePath: string }> {
  const { recursive = true, extensions = DEFAULT_AUDIO_EXTENSIONS } = options;
  const io = getPlatformIO();

  for await (const entry of io.readDir(boundDir)) {
    const boundPath = joinHostPath(boundDir, entry.name);
    const relativePath =
      relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;

    if (entry.isDirectory && recursive) {
      yield* walkBoundDirectory(boundPath, relativePath, options);
    } else if (entry.isFile) {
      const ext = extname(entry.name).toLowerCase();
      if (extensions.includes(ext)) {
        yield { path: boundPath, relativePath };
      }
    }
  }
}

/**
 * Walk `path` for audio files. The root is bound to an absolute spelling at
 * call time (before the first await) and each yielded `path` is bound too, so
 * a cwd change while the walk is in flight cannot redirect discovery.
 * `relativePath` preserves the discovery-relative spelling for display.
 */
export function walkDirectory(
  path: string,
  options: FolderScanOptions = {},
): AsyncGenerator<{ path: string; relativePath: string }> {
  const boundRoot = resolveAbsolutePath(path);
  return walkBoundDirectory(boundRoot, "", options);
}
