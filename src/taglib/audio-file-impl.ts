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
import {
  type Backing,
  createFullBacking,
  createPersistence,
  type Persistence,
} from "./persistence.ts";
import { createBufferHandle } from "./open-handle.ts";
import { renderReplay } from "./partial-save.ts";
import { resolveFileIdentity } from "../utils/file.ts";
import { publishSync } from "../utils/sync-fs.ts";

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

  /** A fresh library-owned handle over bytes — the replay's TagLib object. */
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

  save(options?: SaveOptions): boolean {
    if (this.backing.kind === "partial") {
      throw new FileOperationError(
        "save",
        "Cannot save partially loaded file directly. Use saveToFile() instead",
      );
    }

    this.cachedAudioProperties = null;
    // taglib-a6c: drop the path-mode cache — save() rewrites the file on
    // disk, so a pre-save snapshot would be served as stale post-save data
    this.pathModeBuffer = null;

    const backing = this.backing;
    const origin = backing.originPath;
    const h = this.handle;

    // The baseline the replay reads: the source bytes the handle was opened
    // over (a path-backed handle reads its path; a buffer handle still holds
    // the untouched stream bytes — edits live in TagLib's in-memory objects).
    let fullBytes: Uint8Array;
    if (backing.pathBacked) {
      if (origin === undefined) {
        throw new FileOperationError(
          "save",
          "The path-backed handle has no source path",
        );
      }
      fullBytes = readFileSync(origin);
    } else {
      fullBytes = h.getBuffer();
    }
    if (fullBytes.length === 0) {
      throw new FileOperationError(
        "save",
        "The handle holds no file bytes",
        origin,
      );
    }

    const target = origin ?? "(in-memory buffer)";
    let rendered: Uint8Array;
    try {
      rendered = renderReplay(
        backing.edits,
        (bytes, partial) => this.replayHandle(bytes, partial),
        fullBytes,
        options,
        target,
      );
    } catch (error) {
      // A failed save settles the handle: nothing was published, and the
      // edits must not keep being served as if they were written.
      this.handle.invalidate?.();
      // A path-mode save reported failures by throwing; a buffer handle
      // reported them as `false`.
      if (origin !== undefined) throw error;
      return false;
    }

    // Settle the handle onto the rendered bytes before publishing. For a
    // path-backed handle that releases the native FileStream: on Windows an
    // open destination blocks the rename.
    if (h.loadFromBuffer(rendered) !== true) {
      throw new FileOperationError(
        "save",
        "The file was saved, but the live handle could not be reloaded from the rendered bytes",
        target,
      );
    }
    if (origin !== undefined) {
      const nlink = backing.identity?.nlink ?? 1;
      publishSync(origin, rendered, nlink);
    }
    backing.edits.length = 0;
    if (origin !== undefined) {
      const identity = resolveFileIdentity(origin);
      this.backing = {
        kind: "full",
        pathBacked: false,
        edits: backing.edits,
        originPath: origin,
        ...(identity !== undefined ? { identity } : {}),
      };
    }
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

  async saveToFile(path?: string, options?: SaveOptions): Promise<void> {
    const targetPath = path ?? this.sourcePath;
    if (!targetPath) {
      throw new FileOperationError(
        "save",
        "No file path available. Provide a path or open the file from a path",
      );
    }
    this.backing = await this.persistence.saveToFile(targetPath, options);
    // taglib-a6c: a pre-save path-mode snapshot must not survive any save
    this.pathModeBuffer = null;
  }
}
