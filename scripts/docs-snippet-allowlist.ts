/**
 * Documented snippets that cannot compile as written (taglib-d8dy).
 *
 * The gate checks every TypeScript fence that imports `taglib-wasm`. Add an
 * entry only when the snippet is intentionally partial or illustrative in a way
 * the context preamble cannot model, and state why. The gate fails on a stale
 * entry, so remove the key when the snippet starts compiling.
 *
 * Key format: `<doc path>#<1-based ordinal among that file's TS fences>`.
 */
export const ALLOWLIST: Record<string, string> = {
  "AGENTS.md#10":
    "Shows the Deno and Node.js imports as alternatives in one block; duplicate TagLib and readTags bindings are intentional.",
  "README.md#1":
    "Shows the JSR and npm import specifiers as alternatives in one block; the duplicate TagLib binding is intentional.",
  "docs/advanced/cloudflare-workers.md#6":
    "Compiles with Cloudflare's types, whose Response takes any Uint8Array; the DOM types of this gate do not (taglib-8yd0).",
  "docs/advanced/troubleshooting.md#1":
    "Shows four runtime-specific import alternatives in one block; duplicate TagLib bindings are intentional.",
  "docs/guide/installation.md#1":
    "Shows the JSR and npm import specifiers as alternatives in one block; duplicate TagLib binding is intentional.",
  "docs/guide/album-processing.md#4":
    "The helper getAudioFiles is defined in prose, so the map callback parameter types cannot be inferred.",
  "docs/guide/platform-examples.md#8":
    "SharedWorker 'connect' event is not in lib.webworker's event map; the snippet is platform-specific, not package API.",
  "docs/guide/platform-examples.md#11":
    "Electron main-process example; ipcMain and the untyped tags argument come from the host, not the package.",
};
