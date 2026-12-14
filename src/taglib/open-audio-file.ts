/**
 * TagLib.open() implementation helpers (taglib-xhie split): path mapping,
 * WASI path opens, and buffer opens.
 */

import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import type { AudioFileInput, OpenOptions } from "../types.ts";
import type { NamedAudioInput } from "../types/audio-formats.ts";
import { FileOperationError, InvalidFormatError } from "../errors.ts";
import { isDeno } from "../runtime/detector.ts";
import {
  type FileIdentity,
  isWindowsPlatform,
  resolveAbsolutePath,
  resolveFileIdentity,
  sameFileVersion,
} from "../utils/file.ts";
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

/** Reject a source that changed between identity capture and the read/parse. */
function verifyCapturedIdentity(
  path: string,
  identity: FileIdentity | undefined,
): void {
  if (identity === undefined) return;
  const now = resolveFileIdentity(path);
  if (now === undefined || !sameFileVersion(identity, now)) {
    throw new FileOperationError(
      "read",
      `${path} changed while it was being read`,
      path,
    );
  }
}

/** The concatenated head+tail image a partial handle reads; never a file. */
function windowImage(head: Uint8Array, tail: Uint8Array): Uint8Array {
  if (tail.length === 0) return head;
  const image = new Uint8Array(head.length + tail.length);
  image.set(head, 0);
  image.set(tail, head.length);
  return image;
}

/** Drop trailing `/` or `\` separators without an end-anchored regex (S8786). */
function trimTrailingSeparators(p: string): string {
  let end = p.length;
  while (end > 0) {
    const c = p.charAt(end - 1);
    if (c !== "/" && c !== "\\") break;
    end--;
  }
  return p.slice(0, end);
}

function toWasiPath(osPath: string): string {
  if (!isWindowsPlatform()) {
    // POSIX: keep separators and traversal untouched — backslash is a
    // filename byte, and the filesystem resolves `..` through symlinks.
    return osPath.startsWith("/") ? osPath : `/${osPath}`;
  }

  // Reject UNC paths (\\server\share\...) — not supported in WASI
  if (osPath.startsWith("\\\\") || osPath.startsWith("//")) {
    throw new FileOperationError(
      "read",
      `UNC paths are not supported. Path: ${osPath}`,
    );
  }

  let p = osPath.replaceAll("\\", "/");

  // Resolve relative paths against CWD
  if (!p.startsWith("/") && !/^[A-Za-z]:\//.test(p)) {
    const g = globalThis as Record<string, unknown>;
    const cwd = isDeno()
      ? Deno.cwd()
      : (g.process as { cwd(): string })?.cwd?.();
    if (cwd) {
      p = trimTrailingSeparators(cwd.replaceAll("\\", "/")) + "/" + p;
    }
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
  return !isWindowsPlatform() && absolute.includes("\\");
}

/**
 * WASI path-based I/O: skip buffer loading entirely. Returns undefined when
 * the backend cannot open by path, so the caller takes the buffer route.
 *
 * The content check lives with the WASI host that resolves the path, because a
 * path open is decided by the extension before anything reads the bytes and
 * the boundary's MPEG::File calls any bytes valid — see
 * src/runtime/wasi-adapter/path-open.ts (taglib-j9ld).
 */
export async function openWasiPath(
  module: TagLibModule,
  input: string,
): Promise<AudioFile | undefined> {
  if (!module.isWasi || !module.loadAudioPath) return undefined;
  const absolute = resolveAbsolutePath(input);
  if (needsHostPathResolution(absolute)) return undefined;
  const identity = resolveFileIdentity(absolute);
  const fileHandle = await module.loadAudioPath(toWasiPath(absolute), input);
  try {
    verifyCapturedIdentity(absolute, identity);
  } catch (error) {
    fileHandle.destroy?.();
    throw error;
  }
  const backing = createWasiPathBacking(absolute, identity);
  return new AudioFileImpl(module, fileHandle, absolute, input, backing);
}

/**
 * Only copy when the caller passed a Uint8Array directly, since loadAudioData
 * returns the same reference in that case and the WASI adapter stores the
 * buffer. For all other inputs (path, File, ArrayBuffer), loadAudioData already
 * returns an owned copy.
 */
function callerOwnedCopy(
  input: UnwrappedAudioInput,
  data: Uint8Array,
): Uint8Array {
  if (input instanceof Uint8Array && data.buffer === input.buffer) {
    return new Uint8Array(
      data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    );
  }
  return data;
}

/** Load a buffer/File/path input into a handle and return the AudioFile. */
export async function openFromBuffer(
  module: TagLibModule,
  input: UnwrappedAudioInput,
  options: OpenOptions | undefined,
  sourcePath: string | undefined,
  createFileHandle: CreateFileHandle,
): Promise<AudioFile> {
  const opts = {
    partial: true,
    maxHeaderSize: 1024 * 1024,
    maxFooterSize: 128 * 1024,
    ...options,
  };
  const boundSource =
    sourcePath !== undefined
      ? resolveAbsolutePath(sourcePath)
      : typeof input === "string"
        ? resolveAbsolutePath(input)
        : undefined;
  const readInput = typeof input === "string" ? (boundSource ?? input) : input;
  // Capture the source identity BEFORE reading/parsing, then verify it still
  // matches so the handle never pairs read bytes with another file's identity.
  const identity =
    boundSource !== undefined ? resolveFileIdentity(boundSource) : undefined;
  const loaded = await loadAudioData(readInput, opts);
  if (boundSource !== undefined) {
    verifyCapturedIdentity(boundSource, identity);
  }
  const rawHandle = createFileHandle();
  const fileHandle: WasmFileHandle = module.isWasi
    ? (rawHandle as WasmFileHandle) // WASI raw == library-owned (taglib-0te)
    : wrapEmbindHandle(rawHandle as unknown as EmbindFileHandle);
  try {
    if (loaded.kind === "window") {
      const { head, tail, totalSize } = loaded.window;
      if (fileHandle.loadPartial?.(windowImage(head, tail)) !== true) {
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
        identity,
      );
      return new AudioFileImpl(
        module,
        recordEdits(fileHandle, backing.edits),
        boundSource,
        input,
        backing,
      );
    }
    const uint8Array = callerOwnedCopy(input, loaded.data);
    const success = fileHandle.loadFromBuffer(uint8Array);
    if (!success) {
      throw new InvalidFormatError(
        "Failed to load audio file. File may be corrupted or in an unsupported format",
        uint8Array.byteLength,
      );
    }
    const backing = createFullBacking(boundSource, identity);
    return new AudioFileImpl(module, fileHandle, boundSource, input, backing);
  } catch (error) {
    if (typeof fileHandle.destroy === "function") {
      fileHandle.destroy();
    }
    throw error;
  }
}
