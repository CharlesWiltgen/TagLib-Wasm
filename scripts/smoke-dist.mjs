#!/usr/bin/env node
/**
 * dist smoke test: exercises the emitted dist/ tree — the artifact the npm
 * package actually ships — instead of the TypeScript sources every other test
 * imports. A bundler, lowering or postbuild regression that only affects the
 * shipped tree could otherwise pass the entire suite (taglib-ola2).
 *
 * Both backends run the same scenario end to end: import dist/index.js,
 * initialize, write a tag to a temp copy of a fixture through the public API,
 * read it back, and check an unrelated tag survived.
 *
 * It also checks the declarations as a project does that checks library types and has only
 * the ES2022 and DOM libraries: they must bring what else they need (taglib-mfmy.171).
 *
 * Usage: node scripts/smoke-dist.mjs   (run after `pnpm run build:js` and
 * `pnpm run postbuild`: both wasm artifacts are then read from dist/ — the
 * WASI module from dist/taglib-wasi.wasm, the Emscripten module from
 * dist/taglib-web.wasm and dist/taglib-wrapper.js)
 */

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(rootDir, "tests/test-files/mp3/kiss-snippet.mp3");
const { TagLib, readTags } = await import(
  pathToFileURL(join(rootDir, "dist/index.js")).href
);

const failures = [];

for (const backend of ["wasi", "emscripten"]) {
  const scratch = mkdtempSync(join(tmpdir(), `smoke-dist-${backend}-`));
  const workPath = join(scratch, "kiss-snippet.mp3");
  try {
    copyFileSync(FIXTURE, workPath);

    const taglib = await TagLib.initialize({ forceWasmType: backend });
    await taglib.updateFile(workPath, { title: "Dist Smoke" });

    // Read back through the forced instance: the simple API caches one
    // auto-detected module (src/simple/config.ts), so readTags() alone would
    // always read with the first iteration's backend (review finding).
    const reopened = await taglib.open(workPath);
    try {
      const title = reopened.tag().title;
      const artist = reopened.tag().artist;
      if (title !== "Dist Smoke") {
        throw new Error(`title did not round-trip: ${JSON.stringify(title)}`);
      }
      if (artist !== "Prince") {
        throw new Error(
          `unrelated tag was lost: artist ${JSON.stringify(artist)}`,
        );
      }
    } finally {
      reopened.dispose();
    }

    // The simple-API surface is covered too, on the auto-detected backend.
    const tags = await readTags(workPath);
    if (tags.title?.[0] !== "Dist Smoke") {
      throw new Error(
        `simple read did not see the write: ${JSON.stringify(tags.title)}`,
      );
    }
    console.log(`ok   dist smoke [${backend}] read + write round-trip`);
  } catch (error) {
    failures.push(
      `[${backend}] ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Every declaration file that package.json names for a consumer. */
function declaredTypes(node) {
  if (typeof node === "string") return node.endsWith(".d.ts") ? [node] : [];
  return Object.values(node).flatMap(declaredTypes);
}

const { exports } = JSON.parse(
  readFileSync(join(rootDir, "package.json"), "utf8"),
);
const declarations = declaredTypes(exports).map((file) => join(rootDir, file));
const project = join(
  mkdtempSync(join(tmpdir(), "smoke-types-")),
  "tsconfig.json",
);
writeFileSync(
  project,
  JSON.stringify({
    compilerOptions: {
      noEmit: true,
      strict: true,
      target: "ES2022",
      module: "NodeNext",
      lib: ["ES2022", "DOM"],
      types: [],
      skipLibCheck: false,
    },
    files: declarations,
  }),
);
const checked = spawnSync("tsc", ["-p", project], {
  cwd: rootDir,
  encoding: "utf8",
  env: {
    ...process.env,
    PATH: `${join(rootDir, "node_modules/.bin")}${delimiter}${process.env.PATH}`,
  },
});
rmSync(dirname(project), { recursive: true, force: true });
if (checked.status !== 0) {
  failures.push(`[types] ${checked.error?.message ?? checked.stdout}`);
}
console.log(`${declarations.length} declaration files checked`);

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL dist smoke ${failure}`);
  process.exit(1);
}
console.log("dist smoke passed: both backends, and the types");
