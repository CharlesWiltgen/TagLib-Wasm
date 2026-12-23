/**
 * Directory traversal logic for folder scanning.
 */

import type { FolderScanOptions } from "./types.ts";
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
  recursive: boolean,
  extensions: ReadonlySet<string>,
): AsyncGenerator<ScanFile> {
  try {
    for await (const entry of getPlatformIO().readDir(dir.path)) {
      const found = {
        path: joinHostPath(dir.path, entry.name),
        displayPath: joinDisplayPath(dir.displayPath, entry.name),
      };
      if (entry.isDirectory && recursive) {
        yield* walkBoundDirectory(found, recursive, extensions);
      } else if (entry.isFile) {
        if (extensions.has(extname(entry.name).toLowerCase())) yield found;
      }
    }
  } catch (error) {
    throw fileError(error, { operation: "scan", path: dir.displayPath });
  }
}

/** ".mp3" for "mp3", ".MP3" and ".mp3"; "" stands for a file without an extension. */
function normalizedExtension(extension: string): string {
  if (extension === "") return "";
  return `.${extension.replace(/^\./, "").toLowerCase()}`;
}

async function* walkFrom(
  root: ScanFile,
  { recursive = true, extensions }: FolderScanOptions,
  audioExtensions: () => Promise<readonly string[]>,
): AsyncGenerator<ScanFile> {
  const wanted = extensions ?? (await audioExtensions());
  yield* walkBoundDirectory(
    root,
    recursive,
    new Set(wanted.map(normalizedExtension)),
  );
}

/**
 * Walk `path` for files with one of `options.extensions`, or of `audioExtensions` when it
 * names none. The root is bound to an absolute spelling at
 * call time (before the first await) and each yielded `path` is bound too, so
 * a cwd change while the walk is in flight cannot redirect discovery.
 */
export function walkDirectory(
  path: string,
  options: FolderScanOptions,
  audioExtensions: () => Promise<readonly string[]>,
): AsyncGenerator<ScanFile> {
  const root = { path: resolveAbsolutePath(path), displayPath: path };
  return walkFrom(root, options, audioExtensions);
}
