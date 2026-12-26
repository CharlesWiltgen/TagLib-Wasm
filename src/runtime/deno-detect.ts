/**
 * @fileoverview Detect if running inside a Deno compiled binary
 *
 * Shared by module-loader.ts and deno-compile.ts to avoid duplication.
 * Intentionally zero-dependency to prevent circular imports.
 */

/**
 * Whether the process is a Deno compiled binary, as the runtime itself says it
 * (measured on Deno 2.4 to 2.9). The path of the main module tells nothing: a
 * plain `deno run` can start in a directory named `deno-compile-*` too.
 */
export function isDenoCompiled(): boolean {
  if (typeof Deno === "undefined") return false;
  return (Deno.build as typeof Deno.build | undefined)?.standalone === true;
}
