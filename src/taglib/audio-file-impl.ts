/**
 * AudioFileImpl: save/state operations (taglib-saq6 split). The tag-surface
 * methods live in audio-file-surface.ts; both extend the same property base.
 */

import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import type { OpenOptions } from "../types.ts";
import { errorMessage, FileOperationError } from "../errors.ts";
import { writeFileData } from "../utils/write.ts";
import { getNodeFsSync } from "../utils/node-fs.ts";
import { isDeno } from "../runtime/detector.ts";
import type { AudioFile } from "./audio-file-interface.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { AudioFileSurface } from "./audio-file-surface.ts";
import {
  type MediaChecksum,
  mediaChecksum,
  type MediaChecksumOptions,
} from "./audio-file-checksum.ts";
import { getPlatformIO } from "../runtime/platform-io.ts";
import { resolvesToSameFile, saveViaFreshHandle } from "./save-reconstruct.ts";

/** @internal Exported for unit tests (tests/node-fs-acquisition.test.ts). */
export function readFileSync(path: string): Uint8Array {
  if (isDeno()) return Deno.readFileSync(path);
  const fs = getNodeFsSync();
  if (fs) return new Uint8Array(fs.readFileSync(path));
  throw new FileOperationError(
    "read",
    "node:fs is unavailable in this runtime: cannot read file data from disk",
    path,
  );
}

/**
 * Implementation of AudioFile interface using Embind API.
 *
 * @internal This class is not meant to be instantiated directly.
 * Use TagLib.open() to create instances.
 */
export class AudioFileImpl extends AudioFileSurface implements AudioFile {
  private pathModeBuffer: Uint8Array | null = null;

  constructor(
    module: TagLibModule,
    fileHandle: WasmFileHandle,
    sourcePath?: string,
    originalSource?: string | Uint8Array | ArrayBuffer | File,
    isPartiallyLoaded: boolean = false,
    partialLoadOptions?: OpenOptions,
  ) {
    super(
      module,
      fileHandle,
      sourcePath,
      originalSource,
      isPartiallyLoaded,
      partialLoadOptions,
    );
  }

  save(options?: SaveOptions): boolean {
    if (this.isPartiallyLoaded && this.originalSource) {
      throw new FileOperationError(
        "save",
        "Cannot save partially loaded file directly. Use saveToFile() instead",
      );
    }

    this.cachedAudioProperties = null;
    // taglib-a6c: drop the path-mode cache — save() rewrites the file on
    // disk, so a pre-save snapshot would be served as stale post-save data
    this.pathModeBuffer = null;
    return this.handle.save(options);
  }

  getFileBuffer(): Uint8Array {
    // The handle holds only the header and footer windows: returning that
    // image as the file would drop every byte of audio in between.
    if (this.isPartiallyLoaded) {
      throw new FileOperationError(
        "read",
        "Cannot return the file buffer of a partially loaded file: only its header and footer are in memory. Use saveToFile(), or open it with { partial: false }",
        this.sourcePath,
      );
    }
    const buffer = this.handle.getBuffer();
    if (buffer.length > 0) return buffer;
    // Path-mode WASI: file data lives on disk, not in memory.
    if (this.pathModeBuffer) return this.pathModeBuffer;
    if (this.sourcePath) {
      // taglib-0sv: never swallow read failures into an empty buffer —
      // consumers write the result back to disk, truncating their file.
      try {
        this.pathModeBuffer = readFileSync(this.sourcePath);
        return this.pathModeBuffer;
      } catch (error) {
        if (error instanceof FileOperationError) throw error;
        throw new FileOperationError(
          "read",
          `Cannot return file data: ${errorMessage(error)}`,
          this.sourcePath,
          { cause: error },
        );
      }
    }
    throw new FileOperationError(
      "read",
      "No file data available: in-memory buffer is empty and no source path is set",
    );
  }

  mediaChecksum(options?: MediaChecksumOptions): Promise<MediaChecksum> {
    return mediaChecksum(
      {
        // The cheap, no-IO accessor — `getFileBuffer()` would read the whole
        // file from disk in path mode (and cache it), which the source rule is
        // about to read for itself.
        bytes: this.handle.getBuffer(), // empty in path mode: the data is on disk
        // Both optional fields are conditional: they are `undefined` far more
        // often than not, and `exactOptionalPropertyTypes` refuses an explicit
        // `undefined` on an optional property.
        ...(this.sourcePath !== undefined ? { path: this.sourcePath } : {}),
        // originalSource is the File when the caller passed one. A partial File
        // has no path, so this is the only way back to the real bytes.
        ...(this.originalSource instanceof Blob
          ? { blob: this.originalSource }
          : {}),
        partiallyLoaded: this.isPartiallyLoaded,
      },
      this.getFormat(),
      // Pass the resolver, not its result: the browser build replaces it with
      // a throwing stub, and Uint8Array/File inputs never need the filesystem.
      getPlatformIO,
      options,
    );
  }

  async saveToFile(path?: string, options?: SaveOptions): Promise<void> {
    const targetPath = path ?? this.sourcePath;
    if (!targetPath) {
      throw new FileOperationError(
        "save",
        "No file path available. Provide a path or open the file from a path",
      );
    }

    const source = this.originalSource;
    if (this.isPartiallyLoaded && source) {
      await this.savePartialSource(targetPath, source, options);
    } else if (
      this.module.isWasi &&
      this.sourcePath &&
      targetPath !== this.sourcePath
    ) {
      if (resolvesToSameFile(this.sourcePath, targetPath)) {
        // The target is the source through another spelling, a symlink, or a
        // hard link. Reconstructing would write new bytes over the source
        // while the live handle kept the OLD parsed offsets, so a later
        // in-place save could truncate inside the audio. Saving in place is
        // the same file's one correct destination.
        await this.saveInMemory(targetPath, options);
      } else {
        await this.saveWasiAs(this.sourcePath, targetPath, options);
      }
    } else {
      await this.saveInMemory(targetPath, options);
    }
    // taglib-a6c: the saveViaFreshHandle branches may have rewritten the
    // source on disk; a pre-save snapshot must not survive any save path
    this.pathModeBuffer = null;
  }

  /** Partial source: preserve the unread middle, then clear the partial flag. */
  private async savePartialSource(
    targetPath: string,
    source: string | Uint8Array | ArrayBuffer | File,
    options?: SaveOptions,
  ): Promise<void> {
    // The editing handle read only header+footer, so an empty extra field may
    // just be unread — do not let it wipe the original.
    await saveViaFreshHandle(
      this.module,
      this.handle,
      source,
      targetPath,
      false,
      this.partialDeletedPropertyKeys(),
      options,
    );
    // The handle still holds only the spliced windows, so the file stays
    // partially loaded and every later saveToFile() rebuilds from the original
    // source plus this handle's accumulated edits. Rebuilding from the target
    // instead would pull in whatever audio that path holds by then. An in-place
    // save made the source hold the handle's keys, so a later removal of any of
    // them is a deletion the next rebuild must carry.
    if (targetPath === source) {
      this.partialSourceKeys = new Set(
        Object.keys(this.handle.getProperties()),
      );
    }
  }

  /** WASI path-mode "save as" (taglib-cd0): rebuild from the source bytes. */
  private async saveWasiAs(
    sourcePath: string,
    targetPath: string,
    options?: SaveOptions,
  ): Promise<void> {
    // this.save() writes in-place to the source path and getBuffer() is empty
    // in path mode, so the in-memory branch would mutate the source and never
    // produce targetPath. The editing handle is a full load, so explicit clears
    // must propagate. Only a genuinely different file reaches here: saveToFile
    // resolves same-file spellings/links first, because replacing the source
    // under a live path handle leaves its parsed offsets stale.
    await saveViaFreshHandle(
      this.module,
      this.handle,
      sourcePath,
      targetPath,
      true,
      undefined,
      options,
    );
  }

  /** Save the in-memory handle, writing the resulting bytes to targetPath. */
  private async saveInMemory(
    targetPath: string,
    options?: SaveOptions,
  ): Promise<void> {
    if (!this.save(options)) {
      throw new FileOperationError(
        "save",
        "Failed to save changes to in-memory buffer",
      );
    }
    // Path-mode WASI: save() wrote directly to disk via filesystem syscalls —
    // getFileBuffer() will be empty. Skip writeFileData.
    const buffer = this.handle.getBuffer();
    if (buffer.length > 0) {
      await writeFileData(targetPath, buffer);
    }
  }
}
