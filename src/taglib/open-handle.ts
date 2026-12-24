/**
 * Open a library-owned live handle over bytes.
 *
 * A partial save replays its accepted edits onto a fresh full handle over the
 * complete source — not the user's current handle.
 */
import type { TagLibModule, WasmFileHandle } from "../wasm.ts";

type CreateFileHandle = NonNullable<TagLibModule["createFileHandle"]>;

/** A new handle, branded as the library's own (taglib-0te). */
export function createWasmFileHandle(
  createFileHandle: CreateFileHandle,
): WasmFileHandle {
  return createFileHandle() as WasmFileHandle;
}

/**
 * Load complete bytes into a fresh handle. A rejected load or a thrown
 * projection/parse failure destroys the handle so no native slot or recording
 * survives a failed acquisition.
 */
export function createFullBufferHandle(
  createFileHandle: CreateFileHandle,
  bytes: Uint8Array,
  filenameHint?: string,
  like?: WasmFileHandle,
): WasmFileHandle {
  const fileHandle = createWasmFileHandle(createFileHandle);
  try {
    const nativeClass = like?.nativeClass?.();
    if (nativeClass !== undefined && fileHandle.loadFromBufferLike) {
      fileHandle.loadFromBufferLike(bytes, nativeClass);
    } else {
      fileHandle.loadFromBuffer(bytes, filenameHint);
    }
    return fileHandle;
  } catch (error) {
    if (typeof fileHandle.destroy === "function") fileHandle.destroy();
    throw error;
  }
}
