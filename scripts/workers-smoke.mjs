#!/usr/bin/env node
/**
 * Workers runtime smoke: load the built browser bundle in workerd (via
 * Miniflare) with a statically imported Wasm module and read a tag.
 *
 * workerd rejects runtime Wasm compilation. A static `.wasm` import is a
 * WebAssembly.Module compiled at upload time, and `TagLib.initialize({
 * wasmModule })` instantiates it through Emscripten's `instantiateWasm` hook.
 *
 * This is the CI half of taglib-ma0x; the real-browser check is the
 * agent-browser harness (`pnpm run smoke:browser`).
 *
 * Usage: node scripts/workers-smoke.mjs
 * Requires: a built dist/ (pnpm run build:js && pnpm run build:copy-wasm).
 */
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKER = fileURLToPath(
  new URL("../tests/workers/smoke-worker.mjs", import.meta.url),
);
const BUNDLE = fileURLToPath(
  new URL("../tests/workers/.smoke-worker.bundle.mjs", import.meta.url),
);
const FIXTURE = new URL(
  "../tests/test-files/mp3/kiss-snippet.mp3",
  import.meta.url,
);

const fixture = await readFile(FIXTURE);

// Miniflare cannot follow the browser bundle's dynamic `import()` of
// taglib-wrapper.js, so bundle the JS into one module. The static wasm import
// stays external: Miniflare's CompiledWasm rule turns it into a Module.
const bundled = await build({
  entryPoints: [WORKER],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  conditions: ["browser"],
  external: ["../../dist/taglib-web.wasm"],
  write: false,
  outfile: "smoke-worker.mjs",
  logLevel: "silent",
  plugins: [
    {
      // The Emscripten wrapper's dead Node branch imports "module" for
      // createRequire. Workerd never takes that branch, but esbuild still
      // resolves it; a stub keeps the bundle self-contained.
      name: "stub-node-module",
      setup(build) {
        build.onResolve({ filter: /^module$/ }, () => ({
          path: "module",
          namespace: "taglib-node-stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "taglib-node-stub" }, () => ({
          contents:
            "export function createRequire() { throw new Error('node:module is not available in Workers'); }",
          loader: "js",
        }));
      },
    },
  ],
});

await writeFile(BUNDLE, bundled.outputFiles[0].text);

const mf = new Miniflare({
  modules: true,
  modulesRoot: ROOT,
  scriptPath: BUNDLE,
  compatibilityDate: "2025-01-01",
  modulesRules: [{ type: "CompiledWasm", include: ["**/*.wasm"] }],
  bindings: { FIXTURE_B64: fixture.toString("base64") },
});

try {
  const response = await mf.dispatchFetch("http://localhost/");
  assert.equal(response.status, 200, `HTTP ${response.status}`);
  const data = await response.json();
  assert.deepEqual(
    { ok: data.ok, title: data.title },
    { ok: true, title: "Kiss" },
    `Workers read failed: ${JSON.stringify(data)}`,
  );
  console.log("Workers smoke passed: static wasm module read");
} finally {
  await mf.dispose();
  await rm(BUNDLE, { force: true });
}
