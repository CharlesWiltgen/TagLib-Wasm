/**
 * @fileoverview Shared types for loader configuration
 *
 * Extracted to prevent circular dependencies between index.ts and unified-loader.ts
 */

import type { TagLibError } from "../errors/base.ts";
import { invalidArgument } from "../errors/argument-error.ts";

/**
 * Options for loading the TagLib WebAssembly module
 */
export interface LoadTagLibOptions {
  /**
   * Optional pre-loaded Wasm binary data (Emscripten backend only).
   * If provided, it is used instead of fetching from network, and auto mode
   * selects the Emscripten backend deterministically. Combining with
   * `forceWasmType: "wasi"` throws — the WASI backend loads from a
   * filesystem path or URL; use `wasmUrl` for that backend.
   */
  wasmBinary?: ArrayBuffer | Uint8Array;

  /**
   * Precompiled Wasm module (Emscripten backend only).
   *
   * For hosts that cannot compile Wasm at runtime, where a static `.wasm` import
   * is already a WebAssembly.Module. In Cloudflare Workers the package gives its
   * own when no source is named. Takes precedence over `wasmBinary` and `wasmUrl`;
   * forcing the WASI backend throws.
   */
  wasmModule?: WebAssembly.Module;

  /**
   * Optional custom URL or path for the WASM file.
   * This is passed to the locateFile function.
   */
  wasmUrl?: string;

  /**
   * Force a specific Wasm backend type.
   * Passed through to the unified loader's `selectWasmType()`.
   */
  forceWasmType?: "wasi" | "emscripten";

  /**
   * Disable runtime optimizations (e.g., wasm-opt).
   * Useful for debugging or testing.
   * @default false
   */
  disableOptimizations?: boolean;
}

const invalidOption = (argument: string, reason: string): TagLibError =>
  invalidArgument(argument, reason, { operation: "initialize" });

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d]; // "\0asm"

/**
 * Refuse a Wasm source that the chosen backend cannot take, or that is no Wasm.
 *
 * Left to the Emscripten glue, wrong bytes give an asynchronous
 * `Aborted(CompileError: ...)` that goes straight to the console after the returned
 * promise settles, which a caller can neither attach to a failure nor suppress.
 */
export function assertWasmSource(options?: LoadTagLibOptions | null): void {
  const { forceWasmType, wasmBinary, wasmModule } = options ?? {};
  if (forceWasmType === "wasi" && (wasmBinary || wasmModule)) {
    const given = wasmBinary ? "wasmBinary" : "wasmModule";
    throw invalidOption(
      given,
      `The WASI backend cannot take ${given}: it loads from a path or URL. Use wasmUrl, or leave forceWasmType out to use the Emscripten backend`,
    );
  }
  if (!wasmBinary) return;
  const bytes =
    wasmBinary instanceof Uint8Array ? wasmBinary : new Uint8Array(wasmBinary);
  if (WASM_MAGIC.every((byte, i) => bytes[i] === byte)) return;
  const found = Array.from(bytes.slice(0, 4))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join(" ");
  throw invalidOption(
    "wasmBinary",
    `wasmBinary is not a WebAssembly module: expected the first bytes 00 61 73 6d, found ${found || "none"}, in ${bytes.length} bytes`,
  );
}
