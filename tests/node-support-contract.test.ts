/**
 * Node.js support contract (taglib-t5z4).
 *
 * Two versions, which are not the same fact:
 * - the one that is tested and recommended, in the docs and every workflow;
 * - the oldest that can run the package, in the version check and `engines`.
 *   An older one than the tested is not refused: it is only not tested.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkRuntimeVersion,
  MIN_NODE_20,
  MIN_VERSIONS,
} from "../src/runtime/detector.ts";

const TESTED = "24.24.0";
const ROOT = process.cwd();

function read(path: string): string {
  return readFileSync(resolve(ROOT, path), "utf8");
}

describe("Node.js support contract (taglib-t5z4)", () => {
  it("does not refuse a version for being older than the tested one", () => {
    const refused = ["20.16.0", "22.3.0", "24.0.0", "24.23.0", TESTED].filter(
      (version) => checkRuntimeVersion({ runtime: "Node.js", version }),
    );
    expect(refused).toStrictEqual([]);
  });

  it("package.json engines allows what the version check allows", () => {
    // Repo-owned fixture; the assertion below is the contract being checked.
    const pkg = JSON.parse(read("package.json")) as {
      engines?: { node?: string };
    };
    expect(pkg.engines?.node).toStrictEqual(
      `^${MIN_NODE_20} || >=${MIN_VERSIONS["Node.js"]}`,
    );
  });

  it("every document names the tested version", () => {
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
      stated.map(({ path }) => ({ path, versions: [TESTED] })),
    );
  });

  it.each([
    "docs/concepts/runtime-compatibility.md",
    "docs/guide/installation.md",
  ])("%s states the oldest version of each runtime that starts", (path) => {
    const stated = Array.from(
      read(path).matchAll(/(Bun|Deno|Node\.js) (\d[\d.]*)(?:\+| or higher)/g),
      ([, runtime, version]) => `${runtime} ${version}`,
    ).filter((text) => text !== `Node.js ${TESTED}`);
    expect(new Set(stated)).toStrictEqual(
      new Set([
        `Node.js ${MIN_NODE_20}`,
        ...Object.entries(MIN_VERSIONS).map((entry) => entry.join(" ")),
      ]),
    );
  });

  it("every workflow runs the tested version", () => {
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
        TESTED,
      );
    }
  });
});
