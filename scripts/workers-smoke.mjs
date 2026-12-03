#!/usr/bin/env node
/**
 * Workers runtime smoke: load the built browser bundle in workerd (via
 * Miniflare) and read a tag from a fixture.
 *
 * Three modes exercise the browser loader's network path:
 *   stream   — application/wasm, streaming compile
 *   fallback — wrong MIME, Emscripten's ArrayBuffer fallback
 *   error    — garbage bytes, a rejection rather than a crash
 *
 * The wasm is served by a local HTTP server so the worker's `fetch` has a real
 * response to stream. This is the CI half of taglib-ma0x; the real-browser
 * check is the agent-browser harness (`pnpm run smoke:browser`).
 *
 * Usage: node scripts/workers-smoke.mjs
 * Requires: a built dist/ (pnpm run build:js && pnpm run build:copy-wasm).
 *
 * Currently blocked by taglib-sipr: workerd rejects runtime Wasm compilation
 * ("Wasm code generation disallowed by embedder"), so the Emscripten backend
 * cannot initialize. Keep this out of CI until the static-module path or the
 * claim decision lands.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const DIST = new URL("../dist/", import.meta.url);
const WORKER = fileURLToPath(
  new URL("../tests/workers/smoke-worker.mjs", import.meta.url),
);
const WASM_PATH = new URL("taglib-web.wasm", DIST);
const FIXTURE_PATH = new URL(
  "../tests/test-files/mp3/kiss-snippet.mp3",
  import.meta.url,
);

const wasm = await readFile(WASM_PATH);
const fixture = await readFile(FIXTURE_PATH);
const garbage = new Uint8Array([0x00, 0x01, 0x02, 0x03]);

const server = createServer((request, response) => {
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  const routes = {
    "/wasm": { body: wasm, type: "application/wasm" },
    "/wrong-mime": { body: wasm, type: "application/octet-stream" },
    "/garbage": { body: garbage, type: "application/wasm" },
  };
  const route = routes[path];
  if (!route) {
    response.writeHead(404).end("not found");
    return;
  }
  response.writeHead(200, {
    "Content-Type": route.type,
    "Content-Length": route.body.byteLength,
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  response.end(route.body);
});

const listen = () =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address()));
  });

const address = await listen();
assert(
  address && typeof address === "object",
  "server did not bind a TCP port",
);
const base = `http://127.0.0.1:${address.port}`;

// Miniflare cannot follow the browser bundle's dynamic `import()` of
// taglib-wrapper.js, so bundle the worker and that import into one ESM module.
const bundled = await build({
  entryPoints: [WORKER],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  conditions: ["browser"],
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
const workerScript = bundled.outputFiles[0].text;

const mf = new Miniflare({
  modules: true,
  script: workerScript,
  compatibilityDate: "2025-01-01",
  bindings: {
    WASM_BASE: base,
    FIXTURE_B64: fixture.toString("base64"),
  },
});

try {
  const dispatch = async (mode) => {
    const response = await mf.dispatchFetch(`http://localhost/?mode=${mode}`);
    assert.equal(response.status, 200, `${mode}: HTTP ${response.status}`);
    return response.json();
  };

  const stream = await dispatch("stream");
  assert.deepEqual(
    { mode: stream.mode, ok: stream.ok, title: stream.title },
    { mode: "stream", ok: true, title: "Kiss" },
    `streaming load failed: ${JSON.stringify(stream)}`,
  );

  const fallback = await dispatch("fallback");
  assert.deepEqual(
    { mode: fallback.mode, ok: fallback.ok, title: fallback.title },
    { mode: "fallback", ok: true, title: "Kiss" },
    `arrayBuffer fallback failed: ${JSON.stringify(fallback)}`,
  );

  const error = await dispatch("error");
  assert.equal(
    error.ok,
    false,
    `garbage wasm should reject: ${JSON.stringify(error)}`,
  );
  assert.equal(typeof error.error, "string");
  assert(error.error.length > 0, "garbage wasm rejection had no message");

  console.log("Workers smoke passed: stream, fallback, error");
} finally {
  await mf.dispose();
  await new Promise((resolve) => server.close(resolve));
}
