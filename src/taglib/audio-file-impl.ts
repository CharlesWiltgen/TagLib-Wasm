/**
 * AudioFileImpl: save/state operations (taglib-saq6 split). The tag-surface
 * methods live in audio-file-surface.ts; both extend the same property base.
 */

import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import { invalidArgument } from "../errors/argument-error.ts";
import { taglibError } from "../errors/base.ts";
import { identityUnavailable } from "../errors/file-error.ts";
import { saveRefused } from "../errors/save-error.ts";
import type { AudioFile } from "./audio-file-interface.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { AudioFileSurface } from "./audio-file-surface.ts";
import {
  type MediaChecksum,
  mediaChecksum,
  type MediaChecksumOptions,
} from "./audio-file-checksum.ts";
import { getPlatformIO } from "../runtime/platform-io.ts";
import { readFileIdentitySync, resolveAbsolutePath } from "../utils/file.ts";
import {
  assertSavableHandle,
  type Backing,
  commitFullSave,
  createFullBacking,
  createPersistence,
  type Persistence,
  saveInMemory,
} from "./persistence.ts";
import {
  captureDestinationExpectation,
  type PublishExpectation,
} from "../utils/publish.ts";
import type { FileIdentity } from "../utils/file-identity.ts";
import {
  createSaveDestinations,
  type SaveDestination,
} from "../utils/save-destinations.ts";
import { createFullBufferHandle } from "./open-handle.ts";

type ExpectationTargetSaver = (
  targetPath: string,
  options: SaveOptions | undefined,
  expectation: PublishExpectation,
) => Promise<FileIdentity>;

/** One public saveToFile call queued on this handle. */
type QueuedSave = {
  readonly targetPath: string;
  readonly options: SaveOptions | undefined;
  /** The destination, noted before this call's first await. */
  readonly destination: SaveDestination;
};

const expectationSavers = new WeakMap<AudioFile, ExpectationTargetSaver>();

/**
 * @internal Save to an explicit target with a captured destination expectation.
 * Resolves to the identity of the file it left there.
 */
export function saveToFileWithTargetExpectation(
  file: AudioFile,
  targetPath: string,
  expectation: PublishExpectation,
): Promise<FileIdentity> {
  const saver = expectationSavers.get(file);
  if (saver === undefined) {
    return Promise.reject(
      taglibError(
        "INTERNAL",
        "This is not a file that open() gave",
        {},
        {
          operation: "save",
          path: targetPath,
        },
      ),
    );
  }
  return saver(targetPath, undefined, expectation);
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
  private saveTail: Promise<FileIdentity> | null = null;
  private readonly destinationOf = createSaveDestinations();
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
      (bytes) => this.replayHandle(bytes),
    );
    expectationSavers.set(this, (targetPath, options, expectation) =>
      this.enqueueSave(targetPath, options, expectation),
    );
  }

  /** A fresh library-owned handle over bytes — the partial replay's object. */
  private replayHandle(bytes: Uint8Array): WasmFileHandle {
    // The WASI adapter's factory reads its module off `this`, so call it
    // through the member expression rather than a detached reference. The
    // replay keeps the class the live handle was opened with (slice 1b).
    return createFullBufferHandle(
      this.module,
      () => this.module.createFileHandle(),
      bytes,
      this.sourcePath,
      this.handle,
    );
  }

  save(options?: SaveOptions): true {
    if (this.fileHandle !== null) {
      assertSavableHandle(this.fileHandle, this.sourcePath);
    }
    if (this.pendingSaves > 0) {
      throw saveRefused(
        "save-in-progress",
        "A saveToFile() of this file is not finished. Wait for it first",
        this.sourcePath,
      );
    }
    if (this.backing.kind === "partial") {
      throw saveRefused(
        "partial-load",
        "The file was opened in part. Use saveToFile(), or open it with { partial: false }",
        this.sourcePath,
      );
    }

    this.pathModeBuffer = null;
    const backing = this.backing;
    const origin = backing.originPath;
    const handle = this.handle;

    if (origin === undefined) {
      // An in-memory save has no filesystem destination: never stat or
      // validate a bogus "(in-memory buffer)" path.
      saveInMemory(handle, options);
      return true;
    }

    this.backing = commitFullSave(handle, backing, origin, options).backing;
    this.pathModeBuffer = null;
    return true;
  }

  getFileBuffer(): Uint8Array {
    // The handle holds only the header and footer windows: returning that
    // image as the file would drop every byte of audio in between.
    if (this.backing.kind === "partial") {
      throw invalidArgument(
        "partial",
        "Only the start and the end of this file are in memory. Use saveToFile(), or open it with { partial: false }",
        { operation: "getFileBuffer", path: this.sourcePath },
      );
    }
    const buffer = this.handle.getBuffer();
    if (buffer.length > 0) return buffer;
    // Path-mode WASI: file data lives on disk, not in memory. The cached
    // generation stays private; every caller receives an independent copy so
    // mutation or ArrayBuffer transfer cannot corrupt later readback/checksums.
    if (this.pathModeBuffer) return this.pathModeBuffer.slice();
    if (this.sourcePath) {
      const origin = this.backing.originPath ?? this.sourcePath;
      const identity = this.backing.identity;
      if (identity === undefined) {
        throw identityUnavailable(origin, "read");
      }
      // taglib-0sv: never swallow read failures into an empty buffer —
      // consumers write the result back to disk, truncating their file.
      const bytes = readFileIdentitySync(this.sourcePath, identity);
      this.pathModeBuffer = bytes;
      return bytes.slice();
    }
    throw taglibError(
      "INTERNAL",
      "The open file has neither data in memory nor a path",
      {},
      { operation: "getFileBuffer" },
    );
  }

  mediaChecksum(options?: MediaChecksumOptions): Promise<MediaChecksum> {
    const partiallyLoaded = this.backing.kind === "partial";
    const cachedPathBytes = partiallyLoaded ? null : this.pathModeBuffer;
    const bytes = cachedPathBytes ?? this.handle.getBuffer();
    // A complete resident image (or verified cached path bytes) is the live
    // recording the handle describes; only a handle with no complete bytes
    // falls back to its source.
    const useResident = !partiallyLoaded && bytes.length > 0;
    const identity = this.backing.identity;
    return mediaChecksum(
      {
        bytes,
        // Both optional fields are conditional: they are `undefined` far more
        // often than not, and `exactOptionalPropertyTypes` refuses an explicit
        // `undefined` on an optional property.
        ...(!useResident && this.sourcePath !== undefined
          ? {
              path: this.sourcePath,
              ...(identity !== undefined ? { identity } : {}),
            }
          : {}),
        // originalSource is the File when the caller passed one. A partial File
        // has no path, so this is the only way back to the real bytes.
        ...(!useResident && this.originalSource instanceof Blob
          ? { blob: this.originalSource }
          : {}),
        partiallyLoaded,
      },
      this.getFormat(),
      // Pass the resolver, not its result: the browser build replaces it with
      // a throwing stub, and Uint8Array/File inputs never need the filesystem.
      getPlatformIO,
      options,
    );
  }

  private async performSaveToFile(entry: QueuedSave): Promise<FileIdentity> {
    this.pathModeBuffer = null;
    try {
      const outcome = await this.persistence.saveToFile(
        entry.targetPath,
        entry.options,
        entry.destination,
      );
      this.backing = outcome.backing;
      return outcome.committedIdentity;
    } finally {
      this.pathModeBuffer = null;
    }
  }

  private async enqueueSave(
    targetPath: string,
    options: SaveOptions | undefined,
    expectation?: PublishExpectation,
  ): Promise<FileIdentity> {
    if (this.fileHandle !== null) {
      assertSavableHandle(this.fileHandle, targetPath);
    }
    const destination = this.destinationOf(
      expectation ?? captureDestinationExpectation(targetPath),
    );
    const entry: QueuedSave = { targetPath, options, destination };
    this.pendingSaves++;
    const run = () => this.performSaveToFile(entry);
    const previous = this.saveTail;
    const current = previous === null ? run() : previous.then(run, run);
    this.saveTail = current;
    try {
      return await current;
    } finally {
      this.pendingSaves--;
      if (this.saveTail === current) this.saveTail = null;
    }
  }

  async saveToFile(path?: string, options?: SaveOptions): Promise<void> {
    const source = path ?? this.sourcePath;
    if (!source) {
      throw saveRefused(
        "no-path",
        "The file was opened from data, so saveToFile() needs a path",
      );
    }
    const targetPath = resolveAbsolutePath(source);
    await this.enqueueSave(targetPath, options);
  }
}
