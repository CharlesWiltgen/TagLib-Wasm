/**
 * Node.js support contract (taglib-t5z4).
 *
 * The floor used to be declared four different ways: package.json engines
 * (>=24.0.0), README/docs (24.0.0+), the runtime gate (22.6+), and CI (24 only).
 * One policy is now recorded — Node.js v24.24.0+, the Node 24 LTS release — and
 * this test keeps every declaration in lock-step so they cannot drift again.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { checkRuntimeVersion, MIN_VERSIONS } from "../src/runtime/detector.ts";

const FLOOR = "24.24.0";
const ROOT = process.cwd();

const checkNodeVersion = (version: string) =>
  checkRuntimeVersion({ runtime: "Node.js", version });

function read(path: string): string {
  return readFileSync(resolve(ROOT, path), "utf8");
}

describe("Node.js support contract (taglib-t5z4)", () => {
  it(`runtime gate accepts v${FLOOR} and later`, () => {
    expect(checkNodeVersion(FLOOR)).toBeUndefined();
    expect(checkNodeVersion("24.25.0")).toBeUndefined();
    expect(checkNodeVersion("25.0.0")).toBeUndefined();
  });

  it("runtime gate rejects versions below the documented floor", () => {
    for (const version of ["24.23.0", "22.6.0", "20.18.1"]) {
      const error = checkNodeVersion(version);
      expect(error, `${version} must be rejected`).toBeDefined();
      expect(error!.includes(FLOOR), error).toStrictEqual(true);
    }
  });

  it("package.json engines declares the same floor", () => {
    // Repo-owned fixture; the assertion below is the contract being checked.
    const pkg = JSON.parse(read("package.json")) as {
      engines?: { node?: string };
    };
    expect(pkg.engines?.node).toStrictEqual(`>=${FLOOR}`);
  });

  it("every document that states a floor states the same one", () => {
    const stated = [
      "README.md",
      ".github/CONTRIBUTING.md",
      "docs/guide/installation.md",
      "docs/guide/migrating-to-3.md",
      "docs/guide/platform-examples.md",
      "docs/concepts/runtime-compatibility.md",
    ].map((path) => ({
      path,
      versions: [
        ...new Set(
          Array.from(
            read(path).matchAll(/Node(?:\.js)?\D{0,20}(24\.\d+(?:\.\d+)?)/g),
            (match) => match[1],
          ),
        ),
      ],
    }));
    expect(stated).toStrictEqual(
      stated.map(({ path }) => ({ path, versions: [FLOOR] })),
    );
  });

  it.each([
    "docs/concepts/runtime-compatibility.md",
    "docs/guide/installation.md",
  ])("%s states the floors of Bun and Deno", (path) => {
    const stated = Array.from(
      read(path).matchAll(/(Bun|Deno) (\d[\d.]*)(?:\+| or higher)/g),
      ([, runtime, version]) => `${runtime} ${version}`,
    );
    expect(new Set(stated)).toStrictEqual(
      new Set([`Bun ${MIN_VERSIONS.Bun}`, `Deno ${MIN_VERSIONS.Deno}`]),
    );
  });

  it("every workflow tests the documented floor", () => {
    const dir = resolve(ROOT, ".github/workflows");
    const pins: Array<{ file: string; version: string }> = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".yml"))) {
      const text = read(`.github/workflows/${file}`);
      for (const match of text.matchAll(/node-version:\s*["']?([^"'\s]+)/g)) {
        pins.push({ file, version: match[1] });
      }
    }
    expect(pins.length).toBeGreaterThan(0);
    for (const pin of pins) {
      expect(pin.version, `${pin.file} pins ${pin.version}`).toStrictEqual(
        FLOOR,
      );
    }
  });
});
