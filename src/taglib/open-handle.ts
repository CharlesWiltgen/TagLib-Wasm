/**
 * Open a library-owned live handle over bytes.
 *
 * A partial save replays its accepted edits onto a fresh full handle over the
 * complete source — not the user's current handle. WASI raw handles are
 * already library-owned; Embind handles are wrapped here, the single boundary
 * that brands them (taglib-0te).
 */
import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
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
