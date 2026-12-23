/**
 * A build that lacks one of the two backends must fail, not ship: a package
 * without the WASI binary falls back to Emscripten without a word
 * (taglib-mfmy.10).
 */

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const RUNTIME_FILES = [
  "taglib-wasi.wasm",
  "taglib-web.wasm",
  "taglib-wrapper.d.ts",
  "taglib-wrapper.js",
];

describe("a build without one of the backends fails", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "taglib-build-integrity-"));
    mkdirSync(join(root, "build"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (script: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [resolve("scripts", script), ...args],
      { cwd: root, encoding: "utf8" },
    );
    return { status, output: stdout + stderr };
  };
  const built = (files: string[]) => {
    for (const file of files) writeFileSync(join(root, "build", file), file);
  };
  const copied = () =>
    existsSync(join(root, "dist"))
      ? readdirSync(join(root, "dist")).sort()
      : [];

  it("copies all runtime files to dist/", () => {
    built(RUNTIME_FILES);
    expect([run("copy-runtime-files.mjs").status, copied()]).toStrictEqual([
      0,
      RUNTIME_FILES,
    ]);
  });

  it.each([
    ["taglib-wasi.wasm", "pnpm run build:wasm:wasi"],
    ["taglib-web.wasm", "pnpm run build:wasm:emscripten"],
    ["taglib-wrapper.js", "pnpm run build:wasm:emscripten"],
  ])("copies nothing without %s, and names the command", (missing, command) => {
    built(RUNTIME_FILES.filter((file) => file !== missing));
    const { status, output } = run("copy-runtime-files.mjs");
    expect({
      status,
      names: output.includes(`build/${missing}`) && output.includes(command),
      copied: copied(),
    }).toStrictEqual({ status: 1, names: true, copied: [] });
  });

  it("copies only the glue for a type check, which needs no binary", () => {
    built(["taglib-wrapper.js", "taglib-wrapper.d.ts"]);
    expect([
      run("copy-runtime-files.mjs", "--glue").status,
      copied(),
    ]).toStrictEqual([0, ["taglib-wrapper.d.ts", "taglib-wrapper.js"]]);
  });

  it.skipIf(process.platform === "win32")(
    "builds both backends before the release script runs the tests",
    () => {
      const { stdout } = spawnSync(
        "bash",
        [
          "-c",
          `print_step() { :; }; print_success() { :; }
           print_error() { :; }; print_warning() { :; }
           log=$1; pnpm() { echo "$*" >> "$log"; }
           eval "$(sed -n '/^run_tests() {/,/^}/p' "$2")"
           run_tests; cat "$log"`,
          "bash",
          join(root, "log"),
          resolve("scripts/release-safe.sh"),
        ],
        { encoding: "utf8" },
      );
      expect(
        stdout
          .split("\n")
          .filter((line) => /^(run build|exec vp test)/.test(line)),
      ).toStrictEqual(["run build:release", "exec vp test"]);
    },
  );

  it("finds a dist/ whose WASI binary is missing", () => {
    const dist = join(root, "dist");
    mkdirSync(join(dist, "runtime"), { recursive: true });
    writeFileSync(
      join(dist, "runtime/wasi-host-loader.js"),
      'export const url = new URL("../taglib-wasi.wasm", import.meta.url);\n',
    );
    const without = run("check-dist-resolution.mjs", dist);
    writeFileSync(join(dist, "taglib-wasi.wasm"), "");
    expect([
      without.status,
      without.output.includes("taglib-wasi.wasm"),
      run("check-dist-resolution.mjs", dist).status,
    ]).toStrictEqual([1, true, 0]);
  });
});
