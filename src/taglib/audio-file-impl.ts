/**
 * AudioFileImpl: save/state operations (taglib-saq6 split). The tag-surface
 * methods live in audio-file-surface.ts; both extend the same property base.
 */

import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import type { OpenOptions } from "../types.ts";
import { errorMessage, FileOperationError } from "../errors.ts";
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
import { saveViaFreshHandle } from "./save-reconstruct.ts";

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
  /**
   * The file the editing handle's pending state is layered on: the original
   * source until a destination write commits, then that committed source. A
   * partial handle rebuilds from it; a full buffer handle rebuilds from its
   * live buffer, which in-memory saves advance.
   */
  private committedSource: string | Uint8Array | ArrayBuffer | File | undefined;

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
    this.committedSource = originalSource;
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

  /**
   * Whether the destination resolves to the editing handle's source file.
   * Identity, not string equality: equivalent relative/absolute spellings and
   * symlinks settle in place (plan §B3.7-8).
   */
  private async isSameSource(targetPath: string): Promise<boolean> {
    if (this.sourcePath === undefined) return false;
    if (targetPath === this.sourcePath) return true;
    const io = getPlatformIO();
    if (io.identity === undefined) return false;
    try {
      const [target, source] = await Promise.all([
        io.identity(targetPath),
        io.identity(this.sourcePath),
      ]);
      return target === source;
    } catch {
      return false;
    }
  }

  /**
   * The committed source a reconstruction layers this handle's pending state
   * on. NEVER the older original once a destination write committed, and for
   * an in-memory handle the live buffer (which in-memory saves advance), not
   * an older path.
   */
  private reconstructionSource(): string | Uint8Array | ArrayBuffer | File {
    if (this.isPartiallyLoaded) {
      const source = this.committedSource ?? this.originalSource;
      if (source !== undefined) return source;
    }
    const buffer = this.handle.getBuffer();
    if (buffer.length > 0) return buffer;
    if (this.sourcePath !== undefined) return this.sourcePath;
    const source = this.committedSource ?? this.originalSource;
    if (source === undefined) {
      throw new FileOperationError(
        "save",
        "No source data available to reconstruct the destination from",
      );
    }
    return source;
  }

  async saveToFile(path?: string, options?: SaveOptions): Promise<void> {
    const targetPath = path ?? this.sourcePath;
    if (!targetPath) {
      throw new FileOperationError(
        "save",
        "No file path available. Provide a path or open the file from a path",
      );
    }

    // Always write a reconstructed copy: a different-destination save-as must
    // not settle (or otherwise mutate) the editing handle, and an in-place
    // save settles only AFTER the destination write commits (plan §B3.7-8).
    const inPlace = await this.isSameSource(targetPath);
    const source = this.reconstructionSource();
    const saved = await saveViaFreshHandle(
      this.module,
      this.handle,
      source,
      targetPath,
      !this.isPartiallyLoaded,
      options,
    );
    this.cachedAudioProperties = null;
    // taglib-a6c: a pre-save snapshot must not survive any save path.
    this.pathModeBuffer = null;

    if (inPlace) {
      if (this.isPartiallyLoaded) {
        // A partial handle stays partial but its pending channels settle, and
        // its next rebuild starts from the source just committed.
        this.handle.settlePendingState?.();
        this.committedSource = typeof source === "string" ? source : saved;
      } else if (
        this.module.isWasi &&
        this.sourcePath !== undefined &&
        this.handle.getBuffer().length === 0
      ) {
        // WASI path mode: adopt the committed file and stay path mode.
        this.handle.loadFromPath?.(this.sourcePath);
        this.committedSource = this.sourcePath;
      } else {
        // Adopting the saved bytes clears every pending record and advances
        // the working baseline past an older path (never reload it).
        this.handle.loadFromBuffer(saved);
        this.committedSource = saved;
      }
    } else if (this.sourcePath === undefined) {
      // Different-destination save-as of a pathless buffer: intent stays
      // pending, but the latest saved buffer is the committed source baseline.
      this.committedSource = saved;
    }
  }
}
