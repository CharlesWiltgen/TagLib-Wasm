/**
 * AudioFileImpl: save/state operations (taglib-saq6 split). The tag-surface
 * methods live in audio-file-surface.ts; both extend the same property base.
 */

import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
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
import { resolveAbsolutePath, resolveFileIdentity } from "../utils/file.ts";
import {
  asSaveError,
  type Backing,
  createFullBacking,
  createPersistence,
  createSettledFullBacking,
  type Persistence,
  renderLiveSave,
  validateFullSaveTarget,
} from "./persistence.ts";
import { createBufferHandle } from "./open-handle.ts";
import { unwrapRecordedHandle } from "./partial-edits.ts";
import {
  type PublishExpectation,
  publicationExpectation,
  publishFileSync,
} from "../utils/publish.ts";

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
  private backing: Backing;
  private readonly persistence: Persistence;
  private saveTail: Promise<void> | null = null;
  private pendingSaves = 0;

  constructor(
    module: TagLibModule,
    fileHandle: WasmFileHandle,
    sourcePath?: string,
    originalSource?: string | Uint8Array | ArrayBuffer | File,
    backing?: Backing,
  ) {
    super(module, fileHandle, sourcePath, originalSource);
    this.backing = backing ?? createFullBacking(sourcePath);
    this.persistence = createPersistence(
      () => this.handle,
      () => this.backing,
      (bytes, partial) => this.replayHandle(bytes, partial),
    );
  }

  protected isPartiallyLoaded(): boolean {
    return this.backing.kind === "partial";
  }

  /** A fresh library-owned handle over bytes — the partial replay's object. */
  private replayHandle(bytes: Uint8Array, partial: boolean): WasmFileHandle {
    if (this.module.createFileHandle === undefined) {
      throw new FileOperationError(
        "read",
        "TagLib module not properly initialized: createFileHandle not found",
      );
    }
    // The WASI adapter's factory reads its module off `this`, so call it
    // through the member expression rather than a detached reference.
    return createBufferHandle(
      this.module,
      () => this.module.createFileHandle(),
      bytes,
      partial,
    );
  }

  /** Save a path-backed handle by detaching it into private bytes first. */
  private savePathBacked(
    handle: WasmFileHandle,
    options: SaveOptions | undefined,
    origin: string,
    expectation: PublishExpectation,
  ): void {
    try {
      if (handle.detachBacking?.() !== true) {
        throw new Error("The path-backed handle could not be detached");
      }
    } catch (error) {
      throw asSaveError(error, origin);
    }
    const rendered = renderLiveSave(handle, options, origin);
    try {
      publishFileSync(origin, rendered, expectation);
      if (handle.adoptDetachedBacking?.() !== true) {
        throw new FileOperationError(
          "save",
          "The file was saved, but the live handle could not be adopted as a buffer-backed handle",
          origin,
        );
      }
    } catch (error) {
      handle.invalidate?.();
      throw error;
    }
  }

  private clearCaches(): void {
    this.cachedAudioProperties = null;
    this.pathModeBuffer = null;
  }

  /** In-memory full save (no path destination): false on failure. */
  private saveBufferInMemory(
    handle: WasmFileHandle,
    options: SaveOptions | undefined,
  ): boolean {
    let saved: boolean;
    try {
      saved = handle.save(options);
    } catch {
      handle.invalidate?.();
      return false;
    }
    if (!saved) {
      handle.invalidate?.();
      return false;
    }
    if (handle.getBuffer().length === 0) {
      handle.invalidate?.();
      return false;
    }
    return true;
  }

  save(options?: SaveOptions): boolean {
    if (this.pendingSaves > 0) {
      throw new FileOperationError(
        "save",
        "Cannot call save() while saveToFile() is in progress",
        this.sourcePath,
      );
    }
    if (this.backing.kind === "partial") {
      throw new FileOperationError(
        "save",
        "Cannot save partially loaded file directly. Use saveToFile() instead",
      );
    }

    this.clearCaches();
    const backing = this.backing;
    const origin = backing.originPath;
    const relation = validateFullSaveTarget(
      backing,
      origin ?? "(in-memory buffer)",
    );
    const expectation = publicationExpectation(relation, backing.identity);
    const handle = this.handle;

    if (backing.pathBacked) {
      if (origin === undefined) {
        throw new FileOperationError(
          "save",
          "The path-backed handle has no source path",
        );
      }
      this.savePathBacked(handle, options, origin, expectation);
    } else if (origin !== undefined) {
      const rendered = renderLiveSave(handle, options, origin);
      try {
        publishFileSync(origin, rendered, expectation);
      } catch (error) {
        handle.invalidate?.();
        throw error;
      }
    } else if (!this.saveBufferInMemory(handle, options)) {
      return false;
    }

    if (origin !== undefined) {
      this.backing = createSettledFullBacking(
        origin,
        resolveFileIdentity(origin),
      );
    }
    this.clearCaches();
    return true;
  }

  getFileBuffer(): Uint8Array {
    // The handle holds only the header and footer windows: returning that
    // image as the file would drop every byte of audio in between.
    if (this.backing.kind === "partial") {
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
        partiallyLoaded: this.backing.kind === "partial",
      },
      this.getFormat(),
      // Pass the resolver, not its result: the browser build replaces it with
      // a throwing stub, and Uint8Array/File inputs never need the filesystem.
      getPlatformIO,
      options,
    );
  }

  private async performSaveToFile(
    targetPath: string,
    options: SaveOptions | undefined,
  ): Promise<void> {
    this.clearCaches();
    try {
      const next = await this.persistence.saveToFile(targetPath, options);
      this.backing = next;
      // A partial save-as settles to a full buffer backing: future edits
      // mutate the live object directly, never a retired journal proxy.
      if (next.kind === "full" && this.fileHandle !== null) {
        this.fileHandle = unwrapRecordedHandle(this.fileHandle);
      }
    } finally {
      this.clearCaches();
    }
  }

  async saveToFile(path?: string, options?: SaveOptions): Promise<void> {
    const source = path ?? this.sourcePath;
    if (!source) {
      throw new FileOperationError(
        "save",
        "No file path available. Provide a path or open the file from a path",
      );
    }
    const targetPath = resolveAbsolutePath(source);
    this.pendingSaves++;
    const run = () => this.performSaveToFile(targetPath, options);
    const previous = this.saveTail;
    const current = previous === null ? run() : previous.then(run, run);
    this.saveTail = current;
    try {
      await current;
    } finally {
      this.pendingSaves--;
      if (this.saveTail === current) this.saveTail = null;
    }
  }
}
