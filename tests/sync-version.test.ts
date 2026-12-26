/**
 * @fileoverview `scripts/sync-version.ts` writes and checks every place that states the
 * version, also the links in the docs and examples that load a file of one exact version.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// A git hook sets GIT_DIR and others, which would point these commands at the real repository.
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  ),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const link = (version: string) =>
  `"https://cdn.jsdelivr.net/npm/taglib-wasm@${version}/dist/taglib-web.wasm"`;

const OTHER_TEXT =
  "`npm install taglib-wasm@1`, `taglib-wasm@1.0.0` or `jsr:@charlesw/taglib-wasm@1.0.0/simple`\n";

const filesAt = (version: string): Record<string, string> => ({
  "docs/guide/compilé.md": `${link(version)}\nand ${link(version)}\n${OTHER_TEXT}`,
  "examples/app/README.md": `${link(version)}\n`,
  "jsr.json": `{\n  "version": "${version}"\n}\n`,
  "package.json": `{\n  "version": "${version}"\n}\n`,
  "src/version.ts": `export const VERSION = "${version}";\n`,
});

const OTHER_FILES = {
  "docs/guide/migrating.md": OTHER_TEXT,
  "examples/app/app.ts":
    "`https://cdn.jsdelivr.net/npm/taglib-wasm@${VERSION}/dist/taglib-web.wasm`;\n",
};

describe.skipIf(process.platform === "win32")("sync-version.ts", () => {
  let repo = "";
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env,
      stdio: "pipe",
    }).trim();
  const write = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(repo, dirname(file)), { recursive: true });
      writeFileSync(join(repo, file), text);
    }
  };
  const contents = (files: Record<string, string>) =>
    Object.fromEntries(
      Object.keys(files).map((file) => [
        file,
        readFileSync(join(repo, file), "utf8"),
      ]),
    );
  const run = (cwd: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      join(ROOT, "node_modules/.bin/tsx"),
      [join(ROOT, "scripts/sync-version.ts"), ...args],
      { cwd, encoding: "utf8", env },
    );
    return { status, output: stdout + stderr };
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "taglib-version-"));
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    write({ ...filesAt("1.0.0"), ...OTHER_FILES });
    git("add", "-A");
    git("commit", "-q", "-m", "start");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("sets the version everywhere, and leaves other text alone", () => {
    const { status } = run(repo, "set", "1.1.0-beta.1");
    const beta = contents(filesAt("1.1.0-beta.1"));
    run(repo, "set", "1.1.0");
    expect([
      status,
      beta,
      contents({ ...filesAt("1.1.0"), ...OTHER_FILES }),
    ]).toStrictEqual([
      0,
      filesAt("1.1.0-beta.1"),
      { ...filesAt("1.1.0"), ...OTHER_FILES },
    ]);
  });

  it("names a file whose link has another version", () => {
    const before = run(repo, "check").status;
    write({ "examples/app/README.md": `${link("0.9.0")}\n` });
    const { status, output } = run(repo, "check");
    expect([
      before,
      status,
      output.includes("examples/app/README.md"),
      output.includes("docs/guide/compil"),
    ]).toStrictEqual([0, 1, true, false]);
  });

  it("changes nothing where it cannot find the links", () => {
    rmSync(join(repo, ".git"), { recursive: true });
    expect([
      run(repo, "set", "1.1.0").status,
      contents(filesAt("1.0.0")),
    ]).toStrictEqual([1, filesAt("1.0.0")]);
  });

  it("finds one version in this repository", () => {
    expect(run(ROOT, "check")).toMatchObject({ status: 0 });
  });

  it("has all of its files in the commit that a release makes", () => {
    const release = readFileSync(join(ROOT, "scripts/release-safe.sh"), "utf8");
    const start = release.indexOf("\npublish_release() {\n");
    const body = release.slice(start, release.indexOf("\n}\n", start) + 3);
    run(repo, "set", "1.1.0");
    const script = `print_step() { :; }; print_success() { :; }; print_warning() { :; }
      print_error() { :; }; push_release_commit() { exit 0; }
      pnpm() { "$ROOT/node_modules/.bin/tsx" "$ROOT/$3" "\${@:4}"; }
      ${body}
      publish_release 1.1.0`;
    const { status } = spawnSync("bash", ["-c", script], {
      cwd: repo,
      encoding: "utf8",
      env: { ...env, ROOT },
    });
    expect([
      status,
      git("status", "--short"),
      git("show", "--format=", "--name-only", "-z", "HEAD")
        .split("\0")
        .filter(Boolean),
    ]).toStrictEqual([0, "", Object.keys(filesAt("1.1.0"))]);
  });
});
