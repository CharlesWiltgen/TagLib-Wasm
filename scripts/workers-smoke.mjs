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
// Nothing else is external or stubbed: a user's `wrangler deploy` has no stub.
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
});

await writeFile(BUNDLE, bundled.outputFiles[0].text);

const CONFIGURATIONS = [
  { compatibilityDate: "2024-01-01" },
  { compatibilityDate: "2026-06-01", compatibilityFlags: ["nodejs_compat"] },
];

async function readTagInWorker(configuration) {
  const mf = new Miniflare({
    modules: true,
    modulesRoot: ROOT,
    scriptPath: BUNDLE,
    modulesRules: [{ type: "CompiledWasm", include: ["**/*.wasm"] }],
    bindings: { FIXTURE_B64: fixture.toString("base64") },
    ...configuration,
  });
  try {
    const response = await mf.dispatchFetch("http://localhost/");
    return await response.json();
  } finally {
    await mf.dispose();
  }
}

try {
  for (const configuration of CONFIGURATIONS) {
    const name = JSON.stringify(configuration);
    const data = await readTagInWorker(configuration);
    assert.deepEqual(
      { ok: data.ok, title: data.title },
      { ok: true, title: "Kiss" },
      `Workers read failed with ${name}: ${JSON.stringify(data)}`,
    );
    console.log(`Workers smoke passed with ${name}`);
  }
} finally {
  await rm(BUNDLE, { force: true });
}
