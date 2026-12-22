/**
 * Scanning operations for folder-level metadata reading
 */

import { unexpectedError } from "../errors/unexpected-error.ts";
import type { TagLib } from "../taglib.ts";
import { getTagLib } from "../simple/config.ts";
import { resolveAbsolutePath } from "../utils/file.ts";
import { joinDisplayPath } from "../utils/path.ts";
import { walkDirectory } from "./directory-walker.ts";
import { processBatch, processFileWithTagLib } from "./file-processors.ts";
import type {
  FolderScanItem,
  FolderScanOptions,
  FolderScanResult,
  ScanProcessOptions,
} from "./types.ts";

type ScanFile = {
  readonly path: string;
  readonly displayPath: string;
};

async function scanWithTagLib(
  taglib: TagLib,
  files: readonly ScanFile[],
  opts: ScanProcessOptions,
): Promise<FolderScanItem[]> {
  const { includeProperties, continueOnError, onProgress, totalFound, signal } =
    opts;
  const items: FolderScanItem[] = [];
  let processed = 0;

  const scan = async (file: ScanFile): Promise<FolderScanItem> => {
    try {
      const metadata = await processFileWithTagLib(
        file.path,
        taglib,
        includeProperties,
      );
      return { status: "ok", ...metadata, path: file.displayPath };
    } catch (error) {
      const failure = unexpectedError(error, "scan");
      if (!continueOnError) throw failure;
      return { status: "error", path: file.displayPath, error: failure };
    }
  };
  // Outside the try of scan(): an error of the callback is the caller's, not the file's.
  const processor = async (file: ScanFile): Promise<FolderScanItem> => {
    const item = await scan(file);
    onProgress?.(++processed, totalFound, file.displayPath);
    return item;
  };

  const concurrency = 4;
  const batchSize = concurrency * 10;
  for (let i = 0; i < files.length; i += batchSize) {
    signal?.throwIfAborted();
    const batch = files.slice(i, Math.min(i + batchSize, files.length));
    const batchResults = await processBatch(batch, processor, concurrency);
    items.push(...batchResults);
  }

  return items;
}

/**
 * Scan a folder and read metadata from all audio files
 *
 * @param folderPath - Path to the folder to scan
 * @param options - Scanning options
 * @returns Metadata for all audio files found
 *
 * @example
 * ```typescript
 * const result = await scanFolder("/path/to/music");
 * for (const item of result.items) {
 *   if (item.status === "ok") {
 *     console.log(`${item.path}: ${item.tags.artist} - ${item.tags.title}`);
 *   }
 * }
 * ```
 */
export async function scanFolder(
  folderPath: string,
  options: FolderScanOptions = {},
): Promise<FolderScanResult> {
  // Bind the scan root before the first await; keep the caller's spelling for
  // display paths and export metadata.
  const displayRoot = folderPath;
  const boundRoot = resolveAbsolutePath(folderPath);
  const startTime = Date.now();
  const {
    maxFiles = Infinity,
    includeProperties = true,
    continueOnError = true,
    onProgress,
    signal,
  } = options;

  const files: ScanFile[] = [];

  let fileCount = 0;
  for await (const file of walkDirectory(boundRoot, options)) {
    signal?.throwIfAborted();
    const displayPath = joinDisplayPath(displayRoot, file.relativePath);
    files.push({ path: file.path, displayPath });
    fileCount++;
    if (fileCount >= maxFiles) break;
  }

  const totalFound = files.length;

  const taglib = await getTagLib();

  const processOpts: ScanProcessOptions = {
    includeProperties,
    continueOnError,
    ...(onProgress !== undefined ? { onProgress } : {}),
    totalFound,
    ...(signal !== undefined ? { signal } : {}),
  };

  const items = await scanWithTagLib(taglib, files, processOpts);

  return {
    items,
    duration: Date.now() - startTime,
  };
}
