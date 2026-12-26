#!/usr/bin/env node
/**
 * Workers runtime smoke: import the built package by its name in workerd (via
 * Miniflare), and read a tag in each way the Workers guide shows.
 *
 * workerd rejects runtime Wasm compilation. A static `.wasm` import is a
 * WebAssembly.Module compiled at upload time. The files of the `workerd`
 * condition import it themselves; a Worker can also give it to
 * `TagLib.initialize({ wasmModule })`.
 *
 * Each entry point has a Worker of its own: in one that imports both, either
 * entry could start the library for the other.
 *
 * This is the CI half of taglib-ma0x; the real-browser check is the
 * agent-browser harness (`pnpm run smoke:browser`).
 *
 * Usage: node scripts/workers-smoke.mjs
 * Requires: a built dist/ (pnpm run build:js && pnpm run build:copy-wasm).
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const at = (path) => new URL(`../${path}`, import.meta.url);

const fixture = await readFile(at("tests/test-files/mp3/kiss-snippet.mp3"));
const wasm = await readFile(at("dist/taglib-web.wasm"));

const WORKERS = ["Cloudflare", "Nitro"].flatMap((tool) => [
  {
    worker: "simple-worker.mjs",
    tool,
    expected: { read: "Kiss", write: "New" },
  },
  { worker: "full-worker.mjs", tool, expected: { read: "Kiss" } },
]);
WORKERS.push({
  worker: "module-worker.mjs",
  tool: "other",
  expected: { read: "Kiss" },
});

const CONFIGURATIONS = [
  { compatibilityDate: "2024-01-01" },
  { compatibilityDate: "2026-06-01", compatibilityFlags: ["nodejs_compat"] },
];

// The conditions of a tool, and how it names a Wasm file that it compiles. Wrangler before
// 3.92, older versions of Cloudflare's test runner and a `CompiledWasm` rule for `*.wasm` know
// no `?module`; Nitro starts a file without `?module` itself. A tool without the condition
// `workerd` needs `wasmModule`: with that condition, the entry's own module would hide a fault there.
const TOOLS = {
  Cloudflare: { conditions: ["workerd"], wasmImport: /\.wasm$/ },
  Nitro: { conditions: ["workerd", "unwasm"], wasmImport: /\.wasm\?module$/ },
  other: { conditions: [], wasmImport: /\.wasm$/ },
};

// Miniflare cannot follow the browser bundle's dynamic `import()` of
// taglib-wrapper.js, so bundle the JS into one module, with the conditions that
// the tool uses. Nothing but the wasm is external or stubbed: a user's
// `wrangler deploy` has no stub. As a module of the type "wasm" it becomes a
// WebAssembly.Module.
async function bundle(worker, { conditions, wasmImport }) {
  const bundled = await build({
    entryPoints: [fileURLToPath(at(`tests/workers/${worker}`))],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    conditions: ["worker", "browser", ...conditions],
    plugins: [
      {
        name: "wasm-imports",
        setup(build) {
          build.onResolve({ filter: wasmImport }, () => ({
            path: "./taglib-web.wasm",
            external: true,
          }));
        },
      },
    ],
    write: false,
    outfile: worker,
    logLevel: "silent",
  });
  return bundled.outputFiles[0].text;
}

async function titlesInWorker(contents, configuration) {
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "smoke",
          ...configuration,
          manifest: {
            mainModule: "worker.mjs",
            modules: {
              "worker.mjs": { type: "esm", contents },
              "taglib-web.wasm": { type: "wasm", contents: wasm },
            },
          },
          env: {
            FIXTURE_B64: { type: "text", value: fixture.toString("base64") },
          },
        },
      },
    ],
  });
  try {
    const response = await mf.dispatchFetch("http://localhost/");
    return await response.json();
  } finally {
    await mf.dispose();
  }
}

for (const { worker, tool, expected } of WORKERS) {
  const contents = await bundle(worker, TOOLS[tool]);
  for (const configuration of CONFIGURATIONS) {
    const name = `${worker} by ${tool} with ${JSON.stringify(configuration)}`;
    const titles = await titlesInWorker(contents, configuration);
    assert.deepEqual(
      titles,
      expected,
      `Workers smoke failed for ${name}: ${JSON.stringify(titles)}`,
    );
    console.log(`Workers smoke passed for ${name}`);
  }
}
