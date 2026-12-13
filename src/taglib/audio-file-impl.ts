/**
 * AudioFileImpl: save/state operations (taglib-saq6 split). The tag-surface
 * methods live in audio-file-surface.ts; both extend the same property base.
 *
 * `save()` commits on the editing handle. `saveToFile()` renders the captured
 * write intent on a fresh handle when the destination is a different file, so
 * a save-as never settles the editing handle; an in-place destination saves
 * the handle and settles it.
 */

import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import type { OpenOptions } from "../types.ts";
import {
  errorMessage,
  FileOperationError,
  InvalidFormatError,
} from "../errors.ts";
import { getNodeFsSync } from "../utils/node-fs.ts";
import { readFileData } from "../utils/file.ts";
import { writeFileData } from "../utils/write.ts";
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
import { type EmbindFileHandle, wrapEmbindHandle } from "./embind-adapter.ts";

/** The committed source a save-as renders from. */
type CommittedSource = string | Uint8Array | ArrayBuffer | File;

/** A fresh handle for the backend, derived from the committed source. */
function createRenderHandle(module: TagLibModule): WasmFileHandle {
  const raw = module.createFileHandle();
  return module.isWasi
    ? (raw as unknown as WasmFileHandle) // WASI raw == library-owned (taglib-0te)
    : wrapEmbindHandle(raw as unknown as EmbindFileHandle);
}

/**
 * Render the captured pending-write record on a fresh handle derived from
 * `source`, then save there. The editing handle is never read or settled: a
 * different-destination save-as leaves its staged writes intact.
 */
async function renderSaveBytes(
  module: TagLibModule,
  source: CommittedSource,
  structure: Record<string, unknown>,
  options: SaveOptions | undefined,
  targetPath: string,
): Promise<Uint8Array> {
  const bytes = await readFileData(source);
  const handle = createRenderHandle(module);
  try {
    if (!handle.loadFromBuffer(bytes)) {
      throw new InvalidFormatError("Failed to load full audio file for saving");
    }
    // The working handle adopts the edited structure; its save diffs it
    // against the bytes just loaded, so only the caller's changes are written.
    handle.adoptStructure(structure);
    if (!handle.save(options)) {
      throw new FileOperationError(
        "save",
        "Failed to save changes to full file",
        targetPath,
      );
    }
    return handle.getBuffer();
  } finally {
    handle.destroy();
  }
}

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
   * The complete source of a failed in-place commit attempt. A partial path
   * handle renders from, and overwrites, the same path; after a truncated
   * write the only complete copy left is this one.
   */
  private inPlaceSourceBytes: Uint8Array | null = null;

  constructor(
    module: TagLibModule,
    fileHandle: WasmFileHandle,
    sourcePath?: string,
    originalSource?: CommittedSource,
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
    const saved = this.handle.save(options);
    if (saved) {
      // A successful direct save is the new committed source: any recovery
      // bytes retained from an earlier failed in-place write are stale and
      // must never seed a later saveAs.
      this.inPlaceSourceBytes = null;
    }
    return saved;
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
    // The pre-save snapshot must not survive any save path, including the
    // in-place reload's failure (taglib-a6c, taglib-0sv).
    this.cachedAudioProperties = null;
    this.pathModeBuffer = null;

    const inPlace = await this.#isSameSource(targetPath);

    // WASI path mode commits THROUGH its native file descriptor, so its save
    // is already ordered at the destination. Every other storage (an Embind
    // full load, a WASI buffer, and every partial handle) renders the
    // destination image on a fresh handle and writes it; only then does this
    // handle settle. A failed destination write therefore leaves the pending
    // intent intact instead of burning it before the commit.
    if (inPlace && this.handle.isPathMode?.() === true) {
      if (!this.save(options)) {
        throw new FileOperationError(
          "save",
          "Failed to save changes to full file",
          targetPath,
        );
      }
      return;
    }

    // A partial handle holds only header/footer windows, so it must render
    // from the complete original source; a settled in-place retry renders
    // from the preserved complete source instead of the damaged destination.
    const source =
      this.inPlaceSourceBytes ??
      (this.isPartiallyLoaded
        ? (this.originalSource ?? this.sourcePath ?? this.handle.getBuffer())
        : this.#sourceForRender());
    const sourceBytes = await readFileData(source);
    const bytes = await renderSaveBytes(
      this.module,
      sourceBytes,
      this.handle.exportStructure(),
      options,
      targetPath,
    );
    if (inPlace) {
      // Keep the COMPLETE source across the write: a truncated destination
      // must not become the retry's render source.
      this.inPlaceSourceBytes = sourceBytes;
    }
    await writeFileData(targetPath, bytes);
    if (!inPlace) return;

    // The destination committed. Settlement is a separate operation; a
    // failed reload is reported distinctly and the committed intent is
    // burned (loadFromBuffer clears it on both backends).
    this.inPlaceSourceBytes = null;
    let settled: boolean;
    try {
      settled = this.handle.loadFromBuffer(bytes);
    } catch (error) {
      throw new FileOperationError(
        "save",
        "The file was saved, but the committed bytes could not be reloaded: reopen the file to continue",
        targetPath,
        { cause: error },
      );
    }
    if (!settled) {
      throw new FileOperationError(
        "save",
        "The file was saved, but the committed bytes could not be reloaded: reopen the file to continue",
        targetPath,
      );
    }
  }

  /** The committed source a save-as renders from (never the staged view). */
  #sourceForRender(): CommittedSource {
    if (this.inPlaceSourceBytes !== null) return this.inPlaceSourceBytes;
    const held = this.handle.getBuffer();
    if (held.length > 0) return held;
    if (this.originalSource !== undefined) return this.originalSource;
    if (this.sourcePath !== undefined) return this.sourcePath;
    throw new FileOperationError(
      "save",
      "No source data available to save from",
      this.sourcePath,
    );
  }

  /**
   * Whether the destination is the editing handle's own source file. Identity,
   * not string equality: equivalent relative/absolute spellings, symlinks and
   * hard links are in place.
   */
  async #isSameSource(targetPath: string): Promise<boolean> {
    const source = this.sourcePath;
    if (source === undefined) return false;
    if (targetPath === source) return true;
    const io = getPlatformIO();
    if (io.identity === undefined) return false;
    try {
      const [target, current] = await Promise.all([
        io.identity(targetPath),
        io.identity(source),
      ]);
      return target === current;
    } catch {
      return false;
    }
  }
}
