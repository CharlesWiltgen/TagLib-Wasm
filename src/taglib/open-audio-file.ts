/**
 * TagLib.open() implementation helpers (taglib-xhie split): path mapping,
 * WASI path opens, and buffer opens.
 */

import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import type { AudioFileInput, OpenOptions } from "../types.ts";
import type { NamedAudioInput } from "../types/audio-formats.ts";
import { FileOperationError, InvalidFormatError } from "../errors.ts";
import { resolveAbsolutePath, resolveFileIdentity } from "../utils/file.ts";
import {
  FileIdentityChangedError,
  type FileIdentity,
} from "../utils/file-identity.ts";
import { isWindowsPlatform, type PathPlatform } from "../utils/path.ts";
import type { AudioFile } from "./audio-file-interface.ts";
import { AudioFileImpl } from "./audio-file-impl.ts";
import { loadAudioData } from "./load-audio-data.ts";
import { recordEdits } from "./partial-edits.ts";
import { type EmbindFileHandle, wrapEmbindHandle } from "./embind-adapter.ts";
import {
  createFullBacking,
  createPartialBacking,
  createWasiPathBacking,
} from "./persistence.ts";

type CreateFileHandle = NonNullable<TagLibModule["createFileHandle"]>;
type UnwrappedAudioInput = Exclude<AudioFileInput, NamedAudioInput>;

/** The original source a partial window was read from, when it can produce
 * the opaque middle on a later save. */
function windowSourceOf(
  input: UnwrappedAudioInput,
  sourcePath: string | undefined,
): string | File | undefined {
  if (typeof input === "string") return sourcePath ?? input;
  if (typeof File !== "undefined" && input instanceof File) return input;
  return undefined;
}

export function toWasiPath(osPath: string, platform?: PathPlatform): string {
  // Bind EVERY host-path shape to a fully qualified path BEFORE converting:
  // on Windows `/C/song.mp3` is rooted on the current drive (D:\C\song.mp3),
  // not drive C:, while `/music/song.mp3` is D:\music\song.mp3.
  const bound = resolveAbsolutePath(osPath, platform);
  const windows = platform?.windows ?? isWindowsPlatform();
  if (!windows) {
    // POSIX: keep separators and traversal untouched — backslash is a
    // filename byte, and the filesystem resolves `..` through symlinks.
    return bound.startsWith("/") ? bound : `/${bound}`;
  }

  // Reject UNC paths (\\server\share\...) — not supported in WASI
  if (bound.startsWith("\\\\") || bound.startsWith("//")) {
    throw new FileOperationError(
      "read",
      `UNC paths are not supported. Path: ${osPath}`,
    );
  }

  let p = bound.replaceAll("\\", "/");
  if (!p.startsWith("/") && !/^[A-Za-z]:\//.test(p)) {
    // An unbound drive-relative path (another drive's cwd): the caller must
    // take the buffer route rather than guessing a host path here.
    return osPath;
  }

  // Map drive letter to virtual prefix
  const driveMatch = /^([A-Za-z]):\//.exec(p);
  if (driveMatch) {
    p = `/${driveMatch[1].toUpperCase()}${p.slice(2)}`;
  }
  if (!p.startsWith("/")) p = "/" + p;

  return p;
}

/**
 * The WASI guest's host path resolver rejects `..` segments and rewrites
 * backslashes, so those POSIX paths take the buffer route and let the host
 * filesystem resolve them instead.
 */
function needsHostPathResolution(absolute: string): boolean {
  if (absolute.split(/[\\/]/).includes("..")) return true;
  if (!isWindowsPlatform()) return absolute.includes("\\");
  // UNC paths keep the converter's explicit rejection.
  if (absolute.startsWith("\\\\") || absolute.startsWith("//")) return false;
  // An unbound Windows shape (another drive's relative path) cannot be mapped
  // to a WASI virtual path safely: let the host filesystem open it through
  // the buffer route.
  return !/^[A-Za-z]:[\\/]/.test(absolute);
}

/**
 * WASI path-based I/O: skip buffer loading entirely. Returns undefined when
 * the backend cannot open by path, so the caller takes the buffer route.
 *
 * The path open binds the handle to the descriptor generation the host actually
 * opened (validated against the identity captured before the open), while the
 * shared native selector owns content admission — see
 * src/runtime/wasi-adapter/path-open.ts.
 */
export async function openWasiPath(
  module: TagLibModule,
  input: string,
  absolute: string,
  expectedIdentity?: FileIdentity,
): Promise<AudioFile | undefined> {
  if (!module.isWasi || !module.loadAudioPath) return undefined;
  const bound = resolveAbsolutePath(absolute);
  if (needsHostPathResolution(bound)) return undefined;
  const captured = expectedIdentity ?? resolveFileIdentity(bound);
  const opened = await module.loadAudioPath(toWasiPath(bound), input, captured);
  const backing = createWasiPathBacking(bound, opened.identity);
  return new AudioFileImpl(module, opened.handle, bound, input, backing);
}

/** Load a buffer/File/path input into a handle and return the AudioFile. */
export async function openFromBuffer(
  module: TagLibModule,
  input: UnwrappedAudioInput,
  options: OpenOptions | undefined,
  boundSource: string | undefined,
  createFileHandle: CreateFileHandle,
  expectedIdentity?: FileIdentity,
): Promise<AudioFile> {
  const opts = {
    partial: true,
    maxHeaderSize: 1024 * 1024,
    maxFooterSize: 128 * 1024,
    ...options,
  };
  // The caller binds any string input to an absolute path before the first
  // await; thread that bound spelling through the read and the backing.
  const readInput = typeof input === "string" ? (boundSource ?? input) : input;
  // Only a path string carries a filename hint: File/NamedAudioInput buffers
  // stay content-only, so a mislabeled buffer name cannot admit junk bytes.
  const parseName =
    typeof input === "string" ? (boundSource ?? input) : undefined;
  // Capture the source identity BEFORE reading/parsing. The load read is
  // bound to an opened descriptor and fstat-verified against this generation
  // before and after the read, so the handle never pairs read bytes with
  // another file's identity.
  const identity =
    expectedIdentity !== undefined
      ? expectedIdentity
      : boundSource !== undefined
        ? resolveFileIdentity(boundSource)
        : undefined;
  let loaded;
  try {
    loaded = await loadAudioData(readInput, opts, identity);
  } catch (error) {
    if (
      error instanceof FileIdentityChangedError &&
      boundSource !== undefined
    ) {
      throw new FileOperationError(
        "read",
        `${boundSource} changed while it was being read`,
        boundSource,
        { cause: error },
      );
    }
    throw error;
  }
  // The backing carries the descriptor acquisition's identity, never a later
  // pathname lookup: an unavailable identity stays unavailable and operations
  // that depend on it refuse.
  const captureIdentity = loaded.identity;
  if (loaded.kind === "window") {
    const fileHandle = createWasmFileHandle(module, createFileHandle);
    try {
      const { head, tail, totalSize } = loaded.window;
      if (fileHandle.loadPartial?.(head, tail, totalSize, parseName) !== true) {
        throw new InvalidFormatError(
          "Failed to load audio file. Its metadata window may be corrupted or in an unsupported format",
          totalSize,
        );
      }
      const backing = createPartialBacking(
        windowSourceOf(input, boundSource),
        boundSource,
        { totalSize },
        opts.maxHeaderSize,
        opts.maxFooterSize,
        captureIdentity,
      );
      return new AudioFileImpl(
        module,
        recordEdits(fileHandle, backing.edits),
        boundSource,
        input,
        backing,
      );
    } catch (error) {
      if (typeof fileHandle.destroy === "function") {
        fileHandle.destroy();
      }
      throw error;
    }
  }
  const fileHandle = createFullBufferHandle(
    module,
    loaded.data,
    parseName,
    createFileHandle,
  );
  const backing = createFullBacking(boundSource, captureIdentity);
  return new AudioFileImpl(module, fileHandle, boundSource, input, backing);
}

function createWasmFileHandle(
  module: TagLibModule,
  createFileHandle: CreateFileHandle,
): WasmFileHandle {
  const rawHandle = createFileHandle();
  return module.isWasi
    ? (rawHandle as WasmFileHandle) // WASI raw == library-owned (taglib-0te)
    : wrapEmbindHandle(rawHandle as unknown as EmbindFileHandle);
}

function createFullBufferHandle(
  module: TagLibModule,
  bytes: Uint8Array,
  filenameHint: string | undefined,
  createFileHandle: CreateFileHandle,
): WasmFileHandle {
  const fileHandle = createWasmFileHandle(module, createFileHandle);
  try {
    if (fileHandle.loadFromBuffer(bytes, filenameHint) !== true) {
      throw new InvalidFormatError(
        "Failed to load audio file. File may be corrupted or in an unsupported format",
        bytes.byteLength,
      );
    }
    return fileHandle;
  } catch (error) {
    if (typeof fileHandle.destroy === "function") {
      fileHandle.destroy();
    }
    throw error;
  }
}

/**
 * Open already-acquired private bytes with the original path as the selector's
 * filename hint and the acquisition identity, but no source/origin path: the
 * handle renders in memory and has no in-place save destination.
 */
export function openPrivateBuffer(
  module: TagLibModule,
  bytes: Uint8Array,
  filenameHint: string | undefined,
  identity: FileIdentity | undefined,
  createFileHandle: CreateFileHandle,
): AudioFile {
  const fileHandle = createFullBufferHandle(
    module,
    bytes,
    filenameHint,
    createFileHandle,
  );
  const backing = createFullBacking(undefined, identity);
  return new AudioFileImpl(module, fileHandle, undefined, bytes, backing);
}
