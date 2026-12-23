#!/usr/bin/env node
/**
 * Copies the files a build of the package needs at run time from build/ to
 * dist/. The one list of them: a file that is missing fails the build, because
 * a package without the WASI binary falls back to Emscripten without a word.
 *
 * Usage: node scripts/copy-runtime-files.mjs [--glue]
 *   --glue   only the Emscripten glue: enough for `tsc`, which needs no binary
 */

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const EMSCRIPTEN = "pnpm run build:wasm:emscripten";
const WASI = "pnpm run build:wasm:wasi";

const GLUE = [
  { file: "taglib-wrapper.js", command: EMSCRIPTEN },
  { file: "taglib-wrapper.d.ts", command: EMSCRIPTEN },
];
const BINARIES = [
  { file: "taglib-web.wasm", command: EMSCRIPTEN },
  { file: "taglib-wasi.wasm", command: WASI },
];

const files = process.argv.includes("--glue") ? GLUE : [...GLUE, ...BINARIES];
const missing = files.filter(({ file }) => !existsSync(join("build", file)));

if (missing.length > 0) {
  for (const { file, command } of missing) {
    console.error(`Missing runtime file: build/${file}. Build it: ${command}`);
  }
  process.exit(1);
}

mkdirSync("dist", { recursive: true });
for (const { file } of files) {
  copyFileSync(join("build", file), join("dist", file));
  console.log(`build/${file} -> dist/${file}`);
}
