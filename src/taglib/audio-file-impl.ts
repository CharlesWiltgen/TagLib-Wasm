/**
 * AudioFileImpl: save/state operations (taglib-saq6 split). The tag-surface
 * methods live in audio-file-surface.ts; both extend the same property base.
 */

import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import { errorMessage, FileOperationError } from "../errors.ts";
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
import { sameFileVersion, type FileIdentity } from "../utils/file-identity.ts";
import {
  assertSavableHandle,
  type Backing,
  commitFullSave,
  createFullBacking,
  createPersistence,
  type Persistence,
  renderFailure,
  runRender,
} from "./persistence.ts";
import {
  captureDestinationExpectation,
  destinationAssociationKey,
  type PublishExpectation,
} from "../utils/publish.ts";
import { createFullBufferHandle } from "./open-handle.ts";

type ExpectationTargetSaver = (
  targetPath: string,
  options: SaveOptions | undefined,
  expectation: PublishExpectation,
) => Promise<void>;

/** The observed destination state: absence or one file generation + link count. */
type DestinationState =
  | { readonly kind: "absent" }
  | {
      readonly kind: "existing";
      readonly identity: FileIdentity;
      readonly nlink: number;
    };

function destinationStateOf(expectation: PublishExpectation): DestinationState {
  if (expectation.kind === "absent") return { kind: "absent" };
  return {
    kind: "existing",
    identity: expectation.identity,
    nlink: expectation.nlink ?? expectation.identity.nlink,
  };
}

function sameDestinationState(
  a: DestinationState,
  b: DestinationState,
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "absent") return true;
  if (b.kind !== "existing") return false;
  return sameFileVersion(a.identity, b.identity) && a.nlink === b.nlink;
}

/** Build an existing expectation that keeps this call's bound canonical target. */
function expectationWithIdentity(
  binding: PublishExpectation,
  identity: FileIdentity,
): PublishExpectation {
  const expectedLinks =
    binding.kind === "existing"
      ? (binding.nlink ?? binding.identity.nlink)
      : identity.nlink;
  return {
    kind: "existing",
    identity,
    nlink: expectedLinks,
    ...(binding.resolved !== undefined ? { resolved: binding.resolved } : {}),
    ...(binding.parent !== undefined ? { parent: binding.parent } : {}),
    ...(binding.parentIdentity !== undefined
      ? { parentIdentity: binding.parentIdentity }
      : {}),
  };
}

/** One public saveToFile call queued on this handle. */
type QueuedSave = {
  readonly targetPath: string;
  readonly options: SaveOptions | undefined;
  /** Verified destination expectation captured before this call's first await. */
  readonly capturedExpectation: PublishExpectation;
  /** Canonical destination key used to associate queued saves. */
  readonly bindingKey: string | undefined;
  /** The newest earlier pending save for the same canonical destination. */
  readonly predecessor: QueuedSave | undefined;
  /** The identity this save committed, available to later saves on the same handle. */
  committedIdentity?: FileIdentity;
  /** Canonical destination path this save committed to. */
  committedResolved?: string;
  /** Destination states this save's committed generation is a successor of. */
  successorStates?: DestinationState[];
};

const expectationSavers = new WeakMap<AudioFile, ExpectationTargetSaver>();

/** @internal Save to an explicit target with a captured destination expectation. */
export function saveToFileWithTargetExpectation(
  file: AudioFile,
  targetPath: string,
  expectation: PublishExpectation,
): Promise<void> {
  const saver = expectationSavers.get(file);
  if (saver === undefined) {
    return Promise.reject(
      new FileOperationError(
        "save",
        "Cannot bind the destination expectation to this audio file",
        targetPath,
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
  private saveTail: Promise<void> | null = null;
  private pendingSaves = 0;
  /** The newest pending save for each target path on this handle. */
  private readonly pendingTargets = new Map<string, QueuedSave>();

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

  protected isPartiallyLoaded(): boolean {
    return this.backing.kind === "partial";
  }

  /** A fresh library-owned handle over bytes — the partial replay's object. */
  private replayHandle(bytes: Uint8Array): WasmFileHandle {
    if (this.module.createFileHandle === undefined) {
      throw new FileOperationError(
        "read",
        "TagLib module not properly initialized: createFileHandle not found",
      );
    }
    // The WASI adapter's factory reads its module off `this`, so call it
    // through the member expression rather than a detached reference.
    return createFullBufferHandle(
      this.module,
      () => this.module.createFileHandle(),
      bytes,
      this.sourcePath,
    );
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
    const outcome = runRender(handle, options);
    if (outcome.status === "failed") {
      // A path-mode native error arrives as a FileOperationError cause; keep
      // that contract. Every other generic render failure returns false.
      if (outcome.error instanceof FileOperationError) throw outcome.error;
      return false;
    }
    try {
      if (handle.getBufferSize() === 0) {
        handle.invalidate?.();
        return false;
      }
    } catch {
      handle.invalidate?.();
      return false;
    }
    return true;
  }

  save(options?: SaveOptions): boolean {
    if (this.fileHandle !== null) {
      assertSavableHandle(this.fileHandle, this.sourcePath);
    }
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
    const handle = this.handle;

    if (origin === undefined) {
      if (backing.pathBacked) {
        throw new FileOperationError(
          "save",
          "The path-backed handle has no source path",
        );
      }
      // An in-memory save has no filesystem destination: never stat or
      // validate a bogus "(in-memory buffer)" path.
      if (!this.saveBufferInMemory(handle, options)) return false;
      this.clearCaches();
      return true;
    }

    this.backing = commitFullSave(handle, backing, origin, options).backing;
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
    // Path-mode WASI: file data lives on disk, not in memory. The cached
    // generation stays private; every caller receives an independent copy so
    // mutation or ArrayBuffer transfer cannot corrupt later readback/checksums.
    if (this.pathModeBuffer) return this.pathModeBuffer.slice();
    if (this.sourcePath) {
      const origin = this.backing.originPath ?? this.sourcePath;
      const identity = this.backing.identity;
      if (identity === undefined) {
        throw new FileOperationError(
          "read",
          `Cannot read back the source: cannot establish the file identity for ${origin}`,
          this.sourcePath,
        );
      }
      // taglib-0sv: never swallow read failures into an empty buffer —
      // consumers write the result back to disk, truncating their file.
      try {
        const bytes = readFileIdentitySync(this.sourcePath, identity);
        this.pathModeBuffer = bytes;
        return bytes.slice();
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

  private async performSaveToFile(entry: QueuedSave): Promise<void> {
    const predecessor = entry.predecessor;
    const predecessorIdentity = predecessor?.committedIdentity;
    const capturedState = destinationStateOf(entry.capturedExpectation);
    // An inode-keyed association (hard-linked write-through destination) has
    // already verified the shared file; path-keyed association must also
    // commit to the same canonical destination.
    const sameDestinationBinding =
      entry.bindingKey !== undefined &&
      (entry.bindingKey.startsWith("inode:") ||
        (predecessor?.committedResolved !== undefined &&
          `path:${predecessor.committedResolved}` === entry.bindingKey));
    const acceptsSuccessor =
      predecessorIdentity !== undefined &&
      sameDestinationBinding &&
      predecessor?.successorStates !== undefined &&
      predecessor.successorStates.some((state) =>
        sameDestinationState(state, capturedState),
      );
    const expectation = acceptsSuccessor
      ? expectationWithIdentity(entry.capturedExpectation, predecessorIdentity)
      : entry.capturedExpectation;
    this.clearCaches();
    try {
      const outcome = await this.persistence.saveToFile(
        entry.targetPath,
        entry.options,
        expectation,
      );
      entry.committedIdentity = outcome.committedIdentity;
      if (expectation.resolved !== undefined) {
        entry.committedResolved = expectation.resolved;
      }
      entry.successorStates = acceptsSuccessor
        ? [
            ...(predecessor?.successorStates ?? []),
            {
              kind: "existing",
              identity: predecessorIdentity,
              nlink: predecessorIdentity.nlink,
            },
          ]
        : [capturedState];
      this.backing = outcome.backing;
    } finally {
      this.clearCaches();
    }
  }

  private async enqueueSave(
    targetPath: string,
    options: SaveOptions | undefined,
    expectation?: PublishExpectation,
  ): Promise<void> {
    if (this.fileHandle !== null) {
      assertSavableHandle(this.fileHandle, targetPath);
    }
    const capturedExpectation =
      expectation ?? captureDestinationExpectation(targetPath);
    const bindingKey = destinationAssociationKey(capturedExpectation);
    const entry: QueuedSave = {
      targetPath,
      options,
      capturedExpectation,
      bindingKey,
      predecessor:
        bindingKey !== undefined
          ? this.pendingTargets.get(bindingKey)
          : undefined,
    };
    if (bindingKey !== undefined) {
      this.pendingTargets.set(bindingKey, entry);
    }
    this.pendingSaves++;
    const run = () => this.performSaveToFile(entry);
    const previous = this.saveTail;
    const current = previous === null ? run() : previous.then(run, run);
    this.saveTail = current;
    try {
      await current;
    } finally {
      if (
        bindingKey !== undefined &&
        this.pendingTargets.get(bindingKey) === entry
      ) {
        this.pendingTargets.delete(bindingKey);
      }
      this.pendingSaves--;
      if (this.saveTail === current) this.saveTail = null;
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
    return this.enqueueSave(targetPath, options);
  }
}
