/**
 * Open a library-owned live handle over bytes.
 *
 * Both persistence paths need handles over bytes they hold (the complete
 * source, the stored head+tail image) — not the user's current handle. WASI
 * raw handles are already library-owned; Embind handles are wrapped here, the
 * single boundary that brands them (taglib-0te).
 */
import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import { FileOperationError, InvalidFormatError } from "../errors.ts";
import { type EmbindFileHandle, wrapEmbindHandle } from "./embind-adapter.ts";

type CreateFileHandle = NonNullable<TagLibModule["createFileHandle"]>;

export function createBufferHandle(
  module: TagLibModule,
  createFileHandle: CreateFileHandle,
  bytes: Uint8Array,
  partial: boolean,
): WasmFileHandle {
  const rawHandle = createFileHandle();
  const handle: WasmFileHandle = module.isWasi
    ? (rawHandle as WasmFileHandle) // WASI raw == library-owned (taglib-0te)
    : wrapEmbindHandle(rawHandle as unknown as EmbindFileHandle);
  const loaded = partial
    ? handle.loadPartial?.(bytes)
    : handle.loadFromBuffer(bytes);
  if (loaded !== true) {
    if (typeof handle.destroy === "function") handle.destroy();
    throw new InvalidFormatError(
      "Failed to load audio file. File may be corrupted or in an unsupported format",
      bytes.byteLength,
    );
  }
  return handle;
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
