/**
 * @fileoverview Helper utilities for using TagLib-Wasm in Deno compiled binaries
 *
 * This module provides simplified initialization for offline usage in compiled
 * Deno binaries, with automatic detection and embedded WASM loading.
 *
 * @module taglib-wasm/deno-compile
 */

import { TagLib } from "./taglib.ts";
import { taglibError } from "./errors/base.ts";
import { fileError, isFileNotFound } from "./errors/file-error.ts";
import { isDenoCompiled } from "./runtime/deno-detect.ts";
import { fileUrlToPath } from "./utils/path.ts";
import { writeFileData } from "./utils/write.ts";
export { isDenoCompiled } from "./runtime/deno-detect.ts";

/**
 * Where {@link prepareWasmForEmbedding} looks for the Emscripten binary, in
 * order, resolved relative to this module.
 *
 * `build/` comes first deliberately: it holds the committed, authoritative
 * artifact, while `dist/` is gitignored scratch that only the npm chain
 * (`build:copy-wasm`/`postbuild`) refreshes. A stale `dist/` in a working
 * checkout would otherwise silently shadow a freshly built binary. Published
 * packages ship no `build/` (it is absent from package.json's `files`), so
 * resolution there falls through to `dist/` exactly as before.
 */
export const WASM_EMBED_SEARCH_PATHS: readonly string[] = [
  "../build/taglib-web.wasm",
  "../dist/taglib-web.wasm",
  "./node_modules/taglib-wasm/dist/taglib-web.wasm",
];

/**
 * Initialize TagLib with automatic handling for Deno compiled binaries.
 *
 * In compiled binaries, this function attempts to load embedded WASM from a
 * specified path relative to the binary. Both that attempt and the detection
 * above are gated on `isDenoCompiled()`, which recognizes both compiled-binary
 * main-module forms (the `deno-compile://` scheme through Deno 2.8, and the
 * `file://` URL under a `deno-compile-<name>` path on Deno 2.9+). When no
 * embedded file is found it falls back to the Wasm resolved from this package.
 * `deno compile` embeds the whole package tree, so that fallback is present
 * inside a compiled binary too: `--include` pins the copy you tested rather
 * than repairing a missing file.
 *
 * @param embeddedWasmPath - Path to embedded WASM file (default: './taglib-web.wasm')
 * @returns Promise resolving to initialized TagLib instance
 *
 * @example
 * ```typescript
 * // Basic usage with default path
 * const taglib = await initializeForDenoCompile();
 *
 * // Custom embedded WASM path
 * const taglib = await initializeForDenoCompile('./assets/taglib-web.wasm');
 *
 * // Compile command:
 * // deno compile --allow-read --include taglib-web.wasm myapp.ts
 * ```
 */
export async function initializeForDenoCompile(
  embeddedWasmPath = "./taglib-web.wasm",
): Promise<TagLib> {
  // Only attempt embedded loading in compiled binaries
  if (isDenoCompiled()) {
    const strategies: Array<() => Promise<Uint8Array>> = [
      // Relative to user's entry point (where --include embeds files)
      () => Deno.readFile(new URL(embeddedWasmPath, Deno.mainModule)),
      // Relative to this library module
      () => Deno.readFile(new URL(embeddedWasmPath, import.meta.url)),
      // CWD fallback (last resort — depends on where the binary is invoked)
      () => Deno.readFile(embeddedWasmPath),
    ];

    for (const strategy of strategies) {
      try {
        const wasmBinary = await strategy();
        return await TagLib.initialize({
          wasmBinary,
          forceWasmType: "emscripten",
        });
      } catch {
        // Try next strategy
      }
    }

    console.warn(`Could not load embedded WASM from ${embeddedWasmPath}`);
    console.warn(
      "Falling back to the Wasm shipped in this package (not a network fetch)",
    );
  }

  // Fall back to the Wasm resolved from this package (Emscripten buffer mode;
  // no network fetch happens on this path).
  return await TagLib.initialize({ forceWasmType: "emscripten" });
}

/**
 * Helper function to prepare a WASM file for embedding in a compiled binary.
 * This function copies the WASM file from node_modules to a local path.
 *
 * @param outputPath - Where to save the WASM file (default: './taglib-web.wasm')
 *
 * @example
 * ```typescript
 * // In your build script:
 * await prepareWasmForEmbedding('./assets/taglib-web.wasm');
 *
 * // Then compile with:
 * // deno compile --allow-read --include assets/taglib-web.wasm myapp.ts
 * ```
 */
export async function prepareWasmForEmbedding(
  outputPath = "./taglib-web.wasm",
): Promise<void> {
  const candidates = WASM_EMBED_SEARCH_PATHS.map(
    (path) => new URL(path, import.meta.url),
  );
  for (const source of candidates) {
    let wasm: Uint8Array;
    try {
      wasm = await Deno.readFile(source);
    } catch (error) {
      if (isFileNotFound(error)) continue;
      throw fileError(error, { operation: "read", path: source.href });
    }
    await writeFileData(outputPath, wasm);
    console.log(
      `WASM file copied from ${fileUrlToPath(source)} to ${outputPath}`,
    );
    console.log(
      `Include this file when compiling: deno compile --include ${outputPath} ...`,
    );
    return;
  }
  throw taglibError(
    "FILE_NOT_FOUND",
    `taglib-web.wasm is in none of ${WASM_EMBED_SEARCH_PATHS.join(", ")}`,
    {},
    { operation: "read" },
  );
}
