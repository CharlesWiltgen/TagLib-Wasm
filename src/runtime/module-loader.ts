/**
 * @fileoverview Module loading functions for TagLib Wasm initialization
 *
 * Handles both WASI (optimal for Deno/Node.js) and Emscripten (browser fallback)
 * module loading strategies.
 */

import type { LoadTagLibOptions } from "./loader-types.ts";
import { assertWasmSource } from "./loader-types.ts";
import { loadEmscriptenModule } from "./emscripten-loader.ts";
import type { TagLibModule } from "../wasm.ts";
import { taglibError } from "../errors/base.ts";
import { startupError } from "../errors/unexpected-error.ts";
import { isDenoCompiled } from "./deno-detect.ts";
import { checkRuntimeVersion, runtimeVersion } from "./detector.ts";

/** Validate backend/version preconditions before loading. */
function validateLoadPreconditions(options?: LoadTagLibOptions): void {
  const current = runtimeVersion();
  const versionError = checkRuntimeVersion(current);
  if (current && versionError) {
    throw taglibError(
      "ENVIRONMENT",
      versionError,
      {},
      { operation: "initialize", remedy: `Update ${current.runtime}` },
    );
  }
  assertWasmSource(options);
}

/** Deno compile: load the embedded Wasm, or warn and use the default path. */
async function loadDenoCompiled(
  options?: LoadTagLibOptions,
): Promise<TagLibModule> {
  const wasmBinary = await tryLoadEmbeddedWasm();
  if (!wasmBinary) {
    console.warn(
      "[TagLib] Deno compile detected but embedded Wasm not found. " +
        "Include taglib-web.wasm with: deno compile --include taglib-web.wasm " +
        "(Deno 2.9+; on older versions, see the Deno compile guide)",
    );
  }
  return loadEmscriptenModule({
    ...options,
    forceWasmType: "emscripten",
    ...(wasmBinary ? { wasmBinary } : {}),
  });
}

/** Unified loader with auto-mode fallback; an explicit WASI choice throws. */
async function loadUnified(options?: LoadTagLibOptions): Promise<TagLibModule> {
  try {
    // Lazy on purpose: the unified loader pulls the Wasm loader graph, and
    // auto mode must be able to fall back to buffer mode when that import
    // fails. A static import would turn the fallback into an init failure.
    const { loadUnifiedTagLibModule } =
      await import("./unified-loader/index.ts");
    return await loadUnifiedTagLibModule({
      ...(options?.wasmBinary !== undefined
        ? { wasmBinary: options.wasmBinary }
        : {}),
      ...(options?.wasmModule !== undefined
        ? { wasmModule: options.wasmModule }
        : {}),
      ...(options?.wasmUrl !== undefined ? { wasmUrl: options.wasmUrl } : {}),
      ...(options?.forceWasmType !== undefined
        ? { forceWasmType: options.forceWasmType }
        : {}),
      debug: false,
    });
  } catch (error) {
    // An explicit backend choice must fail loudly: silently serving the other
    // backend masks backend-specific bugs (taglib-3o4). Auto mode keeps the
    // fallback for resilience.
    const failure = startupError(error);
    if (options?.forceWasmType === "wasi") throw failure;
    console.warn(
      `[TagLib] Unified loader failed, falling back to buffer mode: ${failure.message}`,
    );
    return loadEmscriptenModule(options);
  }
}

/**
 * Load the Wasm module for TagLib.initialize(): WASI on Deno and Node.js (faster access to
 * files), else Emscripten. `options` can name the backend, or give the Wasm file, which
 * must be the Emscripten one (taglib-web.wasm).
 */
export async function loadTagLibModule(
  options?: LoadTagLibOptions,
): Promise<TagLibModule> {
  validateLoadPreconditions(options);

  if (
    !options?.wasmBinary &&
    !options?.wasmModule &&
    !options?.wasmUrl &&
    !options?.forceWasmType &&
    isDenoCompiled()
  ) {
    return loadDenoCompiled(options);
  }

  if (options?.forceWasmType === "emscripten") {
    return loadEmscriptenModule(options);
  }

  return loadUnified(options);
}

/** @internal Try to load embedded Wasm from the default path. */
async function tryLoadEmbeddedWasm(): Promise<Uint8Array | null> {
  // The base is a parameter to hide it from bundlers: Next.js resolves each
  // `new URL("…", import.meta.url)` when it builds, and this file is seldom
  // there (scripts/next-smoke.mjs).
  const beside = (base: string) =>
    Deno.readFile(new URL("./taglib-web.wasm", base));
  const strategies: Array<() => Promise<Uint8Array>> = [
    // Relative to user's entry point (where --include embeds files)
    () => beside(Deno.mainModule),
    // Relative to this library module: a worker has no Deno.mainModule
    () => beside(import.meta.url),
    // CWD fallback (last resort — depends on where the binary is invoked)
    () => Deno.readFile("taglib-web.wasm"),
  ];

  for (const strategy of strategies) {
    try {
      return await strategy();
    } catch {
      // Try next strategy
    }
  }
  return null;
}
