/**
 * Open a library-owned live handle over bytes.
 *
 * A partial save replays its accepted edits onto a fresh full handle over the
 * complete source — not the user's current handle. WASI raw handles are
 * already library-owned; Embind handles are wrapped here, the single boundary
 * that brands them (taglib-0te).
 */
import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import { FileOperationError, InvalidFormatError } from "../errors.ts";
import { type EmbindFileHandle, wrapEmbindHandle } from "./embind-adapter.ts";

type CreateFileHandle = NonNullable<TagLibModule["createFileHandle"]>;

/** Wrap a raw handle: WASI raw handles are already library-owned (taglib-0te). */
export function createWasmFileHandle(
  module: TagLibModule,
  createFileHandle: CreateFileHandle,
): WasmFileHandle {
  const rawHandle = createFileHandle();
  return module.isWasi
    ? (rawHandle as WasmFileHandle) // WASI raw == library-owned (taglib-0te)
    : wrapEmbindHandle(rawHandle as unknown as EmbindFileHandle);
}

/**
 * Load complete bytes into a fresh handle. A rejected load or a thrown
 * projection/parse failure destroys the handle so no native slot or recording
 * survives a failed acquisition.
 */
export function createFullBufferHandle(
  module: TagLibModule,
  createFileHandle: CreateFileHandle,
  bytes: Uint8Array,
  filenameHint?: string,
  like?: WasmFileHandle,
): WasmFileHandle {
  const fileHandle = createWasmFileHandle(module, createFileHandle);
  try {
    const nativeClass = like?.nativeClass?.();
    const loaded =
      nativeClass !== undefined && fileHandle.loadFromBufferLike !== undefined
        ? fileHandle.loadFromBufferLike(bytes, nativeClass)
        : fileHandle.loadFromBuffer(bytes, filenameHint);
    if (loaded !== true) {
      throw new InvalidFormatError(
        "Failed to load audio file. File may be corrupted or in an unsupported format",
        bytes.byteLength,
      );
    }
    return fileHandle;
  } catch (error) {
    if (typeof fileHandle.destroy === "function") fileHandle.destroy();
    throw error;
  }
}

/** Read a complete source again for a partial save; loud on any failure. */
export function sourceReadError(
  target: string,
  cause: unknown,
): FileOperationError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new FileOperationError(
    "save",
    `Cannot save a partially loaded file: its source could not be re-read (${detail}). Nothing was written`,
    target,
    { cause },
  );
}
