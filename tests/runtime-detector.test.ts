/**
 * @fileoverview Tests for runtime detection logic
 *
 * Tests all runtime environment detection scenarios and ensures
 * optimal WASM binary selection for each environment type.
 */

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  canLoadWasmType,
  checkRuntimeVersion,
  detectRuntime,
  getEnvironmentDescription,
  type RuntimeEnvironment,
  type RuntimeName,
  runtimeVersion,
} from "../src/runtime/detector.ts";
import { loadTagLibModule } from "../src/runtime/module-loader.ts";

describe("RuntimeDetector", () => {
  it("detectRuntime - returns valid result structure", () => {
    const result = detectRuntime();

    // Verify all required fields are present
    expect(result.environment).not.toBeNull();
    expect(result.environment).toBeDefined();
    expect(result.wasmType).not.toBeNull();
    expect(result.wasmType).toBeDefined();
    expect(typeof result.supportsFilesystem).toStrictEqual("boolean");
    expect(typeof result.supportsStreaming).toStrictEqual("boolean");
    expect(typeof result.performanceTier).toStrictEqual("number");

    // Verify performance tier is valid
    expect([1, 2, 3].includes(result.performanceTier)).toStrictEqual(true);

    // Verify wasmType is valid
    expect(["wasi", "emscripten"].includes(result.wasmType)).toStrictEqual(
      true,
    );
  });

  it("detectRuntime - Node environment detection", () => {
    const result = detectRuntime();

    // In the Vitest/Node runtime, should detect node-wasi
    expect(result.environment).toStrictEqual("node-wasi");
    expect(result.wasmType).toStrictEqual("wasi");
    expect(result.supportsFilesystem).toStrictEqual(true);
    expect(result.supportsStreaming).toStrictEqual(true);
    expect(result.performanceTier).toStrictEqual(1);
  });

  it("detectRuntime - Bun environment returns bun-wasi", () => {
    const globalAny = globalThis as Record<string, unknown>;
    try {
      // Deno runtime support removed in phase 2; this case no longer has a subject.
      globalAny.Bun = { version: "1.3.8" };

      const result = detectRuntime();
      expect(result.environment).toStrictEqual("bun-wasi");
      expect(result.wasmType).toStrictEqual("wasi");
      expect(result.supportsFilesystem).toStrictEqual(true);
      expect(result.supportsStreaming).toStrictEqual(true);
      expect(result.performanceTier).toStrictEqual(1);
    } finally {
      delete globalAny.Bun;
    }
  });

  it("getEnvironmentDescription - provides human-readable descriptions", () => {
    const environments: RuntimeEnvironment[] = [
      "deno-wasi",
      "node-wasi",
      "bun-wasi",
      "browser",
      "worker",
      "cloudflare",
      "node-emscripten",
    ];

    for (const env of environments) {
      const description = getEnvironmentDescription(env);
      expect(typeof description).toStrictEqual("string");
      expect(description.length > 0).toStrictEqual(true);
      // Description should contain the environment name
      expect(
        description.toLowerCase().includes(env.split("-")[0]),
      ).toStrictEqual(true);
    }
  });

  it("canLoadWasmType - WASI availability check", () => {
    // Under Node, WASI should be available
    expect(canLoadWasmType("wasi")).toStrictEqual(true);

    // Emscripten should always be available
    expect(canLoadWasmType("emscripten")).toStrictEqual(true);
  });

  it("checkRuntimeVersion - accepts the minimum of each runtime and later", () => {
    const accepted = {
      "Node.js": [
        "20.16.0",
        "20.19.5",
        "22.3.0",
        "24.23.0",
        "24.24.0",
        "25.0.0",
        "26.0.0-nightly",
      ],
      Bun: [
        "1.2.10",
        "1.2.10-canary.1",
        "1.2.23",
        "1.3.0",
        "1.4.2",
        "1.10.0",
        "2.0.0",
      ],
      Deno: ["2.4.0", "2.8.0", "2.10.1", "3.0.0", "unknown", ""],
    } as const;
    for (const [runtime, versions] of Object.entries(accepted)) {
      for (const version of versions) {
        expect(
          checkRuntimeVersion({ runtime: runtime as RuntimeName, version }),
          `${runtime} ${version}`,
        ).toBeUndefined();
      }
    }
  });

  it("checkRuntimeVersion - names the runtime, its minimum and its version", () => {
    const rejected = [
      ["Node.js", "18.20.8", "22.3.0"],
      ["Node.js", "20.15.1", "22.3.0"],
      ["Node.js", "21.7.3", "22.3.0"],
      ["Node.js", "22.2.0", "22.3.0"],
      ["Bun", "1.2.9", "1.2.10"],
      ["Bun", "1.2.9-canary.1", "1.2.10"],
      ["Bun", "1.1.45", "1.2.10"],
      ["Deno", "2.3.7", "2.4.0"],
      ["Deno", "1.46.3", "2.4.0"],
    ] as const;
    for (const [runtime, version, minimum] of rejected) {
      expect(checkRuntimeVersion({ runtime, version })).toStrictEqual(
        `${runtime} v${minimum} or higher is required. Current version: v${version}`,
      );
    }
  });

  it("checkRuntimeVersion - accepts an environment that states no version", () => {
    expect(checkRuntimeVersion(undefined)).toBeUndefined();
  });

  // The Node.js these run on is supported: judged by its version, all start.
  describe("in Bun and Deno, which imitate a Node.js version", () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each([
      ["Bun", { version: "1.3.10" }, "1.3.10"],
      ["Deno", { version: { deno: "2.8.0" } }, "2.8.0"],
    ])("runtimeVersion - states the version of %s", (runtime, api, version) => {
      vi.stubGlobal(runtime, api);
      expect(runtimeVersion()).toStrictEqual({ runtime, version });
    });

    it("runtimeVersion - states none where the runtime does not", () => {
      vi.stubGlobal("Bun", {});
      expect(runtimeVersion()).toBeUndefined();
    });

    it.each([
      [
        "Bun",
        { version: "1.2.9" },
        /: Bun v1\.2\.10 or higher is required\. Current version: v1\.2\.9\. Update Bun\.$/,
      ],
      [
        "Deno",
        { version: { deno: "2.3.7" } },
        /: Deno v2\.4\.0 or higher is required\. Current version: v2\.3\.7\. Update Deno\.$/,
      ],
    ])(
      "loadTagLibModule - refuses an old %s",
      async (runtime, api, message) => {
        vi.stubGlobal(runtime, api);
        await expect(loadTagLibModule()).rejects.toThrow(message);
      },
    );

    it.each([
      ["file:///app/main.ts", ["file:///app/taglib-web.wasm"]],
      [undefined, []], // in a worker
    ])(
      "loadTagLibModule - in a compiled Deno program with the main module %s, looks for the Wasm file there and beside its own module",
      async (mainModule, first) => {
        const read: string[] = [];
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.stubGlobal("Deno", {
          build: { standalone: true },
          mainModule,
          readFile: (path: string | URL) => {
            read.push(String(path));
            return Promise.reject(new Error("not embedded"));
          },
        });
        await loadTagLibModule().catch(() => {}); // the glue refuses this Deno
        expect(read.slice(0, first.length + 2)).toStrictEqual([
          ...first,
          new URL("../src/runtime/taglib-web.wasm", import.meta.url).href,
          "taglib-web.wasm",
        ]);
        vi.restoreAllMocks();
      },
    );
  });

  it("runtimeVersion - states the version of Node.js", () => {
    expect(runtimeVersion()).toStrictEqual({
      runtime: "Node.js",
      version: process.versions.node,
    });
  });
});
