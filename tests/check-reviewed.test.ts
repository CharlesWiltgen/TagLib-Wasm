/**
 * @fileoverview `scripts/check-reviewed.sh` lets a release go on only when each commit
 * since the last one has a record of its review. Runs it in small repositories of its own.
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

const SCRIPT = fileURLToPath(
  new URL("../scripts/check-reviewed.sh", import.meta.url),
);

// A git hook sets GIT_DIR and others, which would point these commands at the real repository.
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  ),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

describe.skipIf(process.platform === "win32")("check-reviewed.sh", () => {
  let repo = "";
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env,
      stdio: "pipe",
    }).trim();
  const commit = (file: string, note?: string) => {
    mkdirSync(join(repo, dirname(file)), { recursive: true });
    writeFileSync(join(repo, file), `${Math.random()}`);
    git("add", "-A");
    git("commit", "-q", "-m", `change ${file}`);
    if (note !== undefined) {
      git("notes", "--ref=reviews", "add", "-m", note);
    }
    return git("rev-parse", "--short", "HEAD");
  };
  const check = () => {
    const { status, stdout, stderr } = spawnSync("bash", [SCRIPT], {
      cwd: repo,
      encoding: "utf8",
      env,
    });
    return { status, output: stdout + stderr };
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "taglib-reviewed-"));
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    commit("src/a.ts");
    git("tag", "v1.0.0");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("passes when each commit since the last release has a record", () => {
    commit("src/a.ts", "Reviewed: Opus, no findings");
    commit("docs/a.md", "No review needed: a typo");
    expect(check().status).toBe(0);
  });

  it("names the commits without a record", () => {
    commit("src/a.ts", "Reviewed: Opus, no findings");
    const followUp = commit("src/a.ts");
    const { status, output } = check();
    expect([
      status,
      output.includes(`${followUp} change src/a.ts`),
    ]).toStrictEqual([1, true]);
  });

  it.each([
    "src/a.cpp",
    "src/é.ts",
    "lib/taglib",
    "build/a.wasm",
    "package.json",
    "tsconfig.json",
    ".github/workflows/publish-everywhere.yml",
  ])("takes no excuse for a change of %s", (file) => {
    commit(file, "No review needed: it is small");
    expect(check().status).toBe(1);
  });

  it("takes no excuse for a file moved out of the shipped folders", () => {
    mkdirSync(join(repo, "docs"));
    git("mv", "src/a.ts", "docs/a.ts");
    git("commit", "-q", "-m", "move");
    git("notes", "--ref=reviews", "add", "-m", "No review needed: moved");
    expect(check().status).toBe(1);
  });

  it.each([
    ["nothing of its own", false, 0],
    ["a change of its own", true, 1],
  ])("asks for a record of a merge with %s", (_, changes, status) => {
    git("switch", "-q", "-c", "side");
    commit("src/b.ts", "Reviewed: Opus, no findings");
    git("switch", "-q", "main");
    commit("src/c.ts", "Reviewed: Opus, no findings");
    git("merge", "-q", "--no-commit", "side");
    if (changes) {
      writeFileSync(join(repo, "src/a.ts"), "slipped in");
      git("add", "-A");
    }
    git("commit", "-q", "-m", "merge");
    expect(check().status).toBe(status);
  });

  it("asks for a record of a merge that takes one side of a conflict", () => {
    git("switch", "-q", "-c", "side");
    writeFileSync(join(repo, "src/a.ts"), "\0one");
    git("commit", "-q", "-am", "one");
    git("notes", "--ref=reviews", "add", "-m", "Reviewed: Opus, no findings");
    git("switch", "-q", "main");
    writeFileSync(join(repo, "src/a.ts"), "\0two");
    git("commit", "-q", "-am", "two");
    git("notes", "--ref=reviews", "add", "-m", "Reviewed: Opus, no findings");
    expect(() => git("merge", "-q", "side")).toThrow();
    git("checkout", "-q", "--ours", "src/a.ts");
    git("commit", "-q", "-am", "merge");
    const withoutRecord = check().status;
    git("notes", "--ref=reviews", "add", "-m", "No review needed: a merge");
    expect([withoutRecord, check().status]).toStrictEqual([1, 1]);
  });

  it("does not take another tag for a release", () => {
    commit("src/a.ts");
    git("tag", "v-experiment");
    git("tag", "v2-wip");
    expect(check().status).toBe(1);
  });

  it("fails in a clone that lacks part of the history", () => {
    commit("src/a.ts", "Reviewed: Opus, no findings");
    git("tag", "v1.0.1");
    writeFileSync(join(repo, ".git/shallow"), `${git("rev-parse", "HEAD")}\n`);
    expect(check().status).toBe(1);
  });

  const setVersion = (
    version: string,
    source = `export const VERSION = "${version}";\n`,
  ) => {
    mkdirSync(join(repo, "src"), { recursive: true });
    const json = `{\n  "version": "${version}"\n}\n`;
    writeFileSync(join(repo, "package.json"), json);
    writeFileSync(join(repo, "jsr.json"), json);
    writeFileSync(join(repo, "src/version.ts"), source);
    git("add", "-A");
    git("commit", "-q", "-m", `chore: bump version to ${version}`);
  };

  it("takes one for a commit that only changes the version", () => {
    setVersion("1.0.1");
    git("tag", "v1.0.1");
    setVersion("1.0.2");
    git(
      "notes",
      "--ref=reviews",
      "add",
      "-m",
      "No review needed: version only",
    );
    commit("docs/ü.md", "No review needed: docs");
    expect(check().status).toBe(0);
  });

  it.each(["evil();\n", "\0evil();\n", "++ evil;\n"])(
    "takes none where such a commit also adds %j",
    (more) => {
      setVersion("1.0.1");
      git("tag", "v1.0.1");
      setVersion("1.0.2", `export const VERSION = "1.0.2";\n${more}`);
      git(
        "notes",
        "--ref=reviews",
        "add",
        "-m",
        "No review needed: version only",
      );
      expect(check().status).toBe(1);
    },
  );

  it.each(["", "looks fine", "Reviewed:"])(
    "does not count the record %j",
    (note) => {
      commit("src/a.ts");
      git("notes", "--ref=reviews", "add", "--allow-empty", "-m", note);
      expect(check().status).toBe(1);
    },
  );

  it("fails where it cannot tell what the last release was", () => {
    git("tag", "-d", "v1.0.0");
    expect(check().status).toBe(1);
  });
});

describe.skipIf(process.platform === "win32")("release-safe.sh", () => {
  const release = readFileSync(
    new URL("../scripts/release-safe.sh", import.meta.url),
    "utf8",
  );
  const body = (name: string) => {
    const start = release.indexOf(`\n${name}() {\n`);
    return release.slice(start, release.indexOf("\n}\n", start) + 3);
  };

  it("stops when a record is missing", () => {
    const script = `print_step() { :; }; print_error() { :; }; bash() { return 1; }
      ${body("check_reviews")}
      check_reviews; echo went on`;
    const { status, stdout } = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
    });
    expect([status, stdout]).toStrictEqual([1, ""]);
  });

  it("asks before the version changes, and again before it publishes", () => {
    const order = (text: string, later: string) =>
      text.indexOf("check_reviews\n") > 0 &&
      text.indexOf("check_reviews\n") < text.indexOf(later);
    expect([
      order(body("main"), "Continue with this version change"),
      order(body("publish_release"), "gh workflow run"),
    ]).toStrictEqual([true, true]);
  });
});
