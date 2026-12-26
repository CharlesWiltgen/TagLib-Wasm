/**
 * @fileoverview Browser-only module loader for TagLib Wasm
 *
 * Emscripten-only loader with zero imports of WASI, node:fs, or Deno modules.
 * Used by browser entry points to avoid bundler errors from server-only code paths.
 */

import type { LoadTagLibOptions } from "./loader-types.ts";
import type { TagLibModule } from "../wasm.ts";
import { compiledWasm } from "./compiled-wasm.ts";
import { type EmscriptenFactory, startEmscripten } from "./instantiate-wasm.ts";

// The browser build rewrites both imports to "./taglib-wrapper.js", which lies beside the
// bundle in dist/.
async function loadFactory(): Promise<EmscriptenFactory> {
  try {
    const module = await import("../../build/taglib-wrapper.js");
    return module.default as EmscriptenFactory;
  } catch {
    // dist/ is not in the repository, so this import has no type where it was not built.
    const module: unknown = await import("../../dist/taglib-wrapper.js");
    return (module as { default: EmscriptenFactory }).default;
  }
}

/**
 * Load the TagLib Wasm module using Emscripten only.
 *
 * Import paths use `./` because the browser bundle is output to `dist/`
 * alongside `taglib-wrapper.js` and `taglib-web.wasm` (copied by postbuild).
 *
 * Without a Wasm source in `options`, the module that a Workers entry gave comes first.
 */
export async function loadTagLibModule(
  options?: LoadTagLibOptions,
): Promise<TagLibModule> {
  const isSourceGiven =
    options?.wasmModule || options?.wasmBinary || options?.wasmUrl;
  const wasmModule = isSourceGiven ? undefined : compiledWasm();
  return startEmscripten(
    loadFactory,
    wasmModule ? { wasmModule } : options,
    // Resolve relative to the bundle location (dist/) only when needed:
    // workerd has no import.meta.url, and the wasmModule path must not touch it.
    () => new URL("./taglib-web.wasm", import.meta.url),
  );
}
