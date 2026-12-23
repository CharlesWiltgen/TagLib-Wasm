/**
 * Helper contract tests for `configureEmscriptenModule`.
 *
 * These pin the helper's own laziness, precedence, and empty-string fallback.
 * They cannot see the caller-side shape: the historical workerd defect built
 * `new URL(..., import.meta.url)` *before* calling the helper. That shape is
 * now a type error (the parameter is `() => URL`), and the Workers smoke is
 * the runtime guard for a hoisted-then-wrapped URL.
 */

import { describe, expect, it, vi } from "vite-plus/test";
import {
  configureEmscriptenModule,
  startEmscripten,
} from "../src/runtime/instantiate-wasm.ts";
import { loadTagLibModule } from "../src/runtime/module-loader.ts";
import { expectRejects } from "./_assert-helpers.ts";

const DEFAULT_URL = "https://example.test/default.wasm";

function throwingThunk(): URL {
  throw new Error("default URL must not be resolved");
}

const noFailure = (error: unknown): void => {
  throw error;
};

describe("configureEmscriptenModule", () => {
  it("does not resolve the default URL for a wasmModule", () => {
    const defaultUrl = vi.fn(throwingThunk);

    const wasmModule = new WebAssembly.Module(
      new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );

    const config = configureEmscriptenModule(
      { wasmModule },
      defaultUrl,
      noFailure,
    );

    expect(config.instantiateWasm).toBeTypeOf("function");
    expect(config).not.toHaveProperty("locateFile");
    expect(defaultUrl).not.toHaveBeenCalled();
  });

  it("prefers wasmModule over wasmBinary and wasmUrl", () => {
    const defaultUrl = vi.fn(throwingThunk);
    const wasmModule = new WebAssembly.Module(
      new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );

    const config = configureEmscriptenModule(
      {
        wasmModule,
        wasmBinary: new Uint8Array([0x00]),
        wasmUrl: "https://cdn.test/taglib-web.wasm",
      },
      defaultUrl,
      noFailure,
    );

    expect(config.instantiateWasm).toBeTypeOf("function");
    expect(config).not.toHaveProperty("wasmBinary");
    expect(config).not.toHaveProperty("locateFile");
    expect(defaultUrl).not.toHaveBeenCalled();
  });

  it("prefers wasmBinary over wasmUrl", () => {
    const defaultUrl = vi.fn(throwingThunk);
    const wasmBinary = new Uint8Array([0x00]);

    const config = configureEmscriptenModule(
      { wasmBinary, wasmUrl: "https://cdn.test/taglib-web.wasm" },
      defaultUrl,
      noFailure,
    );

    expect(config.wasmBinary).toBe(wasmBinary);
    expect(config).not.toHaveProperty("locateFile");
    expect(defaultUrl).not.toHaveBeenCalled();
  });

  it("does not resolve the default URL for wasmBinary", () => {
    const defaultUrl = vi.fn(throwingThunk);

    const config = configureEmscriptenModule(
      { wasmBinary: new Uint8Array([0x00]) },
      defaultUrl,
      noFailure,
    );

    expect(config.wasmBinary).toBeInstanceOf(Uint8Array);
    expect(config).not.toHaveProperty("locateFile");
    expect(defaultUrl).not.toHaveBeenCalled();
  });

  it("uses a truthy wasmUrl without resolving the default", () => {
    const defaultUrl = vi.fn(throwingThunk);

    const config = configureEmscriptenModule(
      { wasmUrl: "https://cdn.test/taglib-web.wasm" },
      defaultUrl,
      noFailure,
    );
    const locateFile = config.locateFile as (path: string) => string;

    expect(locateFile("taglib-web.wasm")).toStrictEqual(
      "https://cdn.test/taglib-web.wasm",
    );
    expect(locateFile("taglib-wrapper.js")).toStrictEqual("taglib-wrapper.js");
    expect(defaultUrl).not.toHaveBeenCalled();
  });

  it("resolves the default once for an empty wasmUrl", () => {
    const defaultUrl = vi.fn(() => new URL(DEFAULT_URL));

    const config = configureEmscriptenModule(
      { wasmUrl: "" },
      defaultUrl,
      noFailure,
    );
    const locateFile = config.locateFile as (path: string) => string;

    expect(locateFile("taglib-web.wasm")).toStrictEqual(DEFAULT_URL);
    expect(locateFile("taglib-web.wasm")).toStrictEqual(DEFAULT_URL);
    expect(defaultUrl).toHaveBeenCalledTimes(1);
  });

  it("resolves the default once when no source is given", () => {
    const defaultUrl = vi.fn(() => new URL(DEFAULT_URL));

    const config = configureEmscriptenModule(undefined, defaultUrl, noFailure);
    const locateFile = config.locateFile as (path: string) => string;

    expect(locateFile("taglib-web.wasm")).toStrictEqual(DEFAULT_URL);
    expect(locateFile("taglib-web.wasm")).toStrictEqual(DEFAULT_URL);
    expect(defaultUrl).toHaveBeenCalledTimes(1);
  });
});

describe("startEmscripten", () => {
  // The glue settles nothing when its instantiateWasm hook fails: the load would hang,
  // beside an unhandled rejection that ends a Node.js process.
  it("rejects when a precompiled module is not TagLib's", async () => {
    const wasmModule = new WebAssembly.Module(
      new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60,
        0x00, 0x00, 0x02, 0x07, 0x01, 0x01, 0x78, 0x01, 0x79, 0x00, 0x00,
      ]),
    );
    const error = await expectRejects(
      () => loadTagLibModule({ forceWasmType: "emscripten", wasmModule }),
      "INITIALIZATION",
    );
    expect(error.cause).toBeInstanceOf(Error);
  });

  it("gives a failure of the glue as the cause", async () => {
    const cause = new WebAssembly.CompileError("no Wasm");
    const error = await expectRejects(
      () =>
        startEmscripten(
          () => Promise.resolve(() => Promise.reject(cause)),
          undefined,
          () => new URL(DEFAULT_URL),
        ),
      "INITIALIZATION",
      "no Wasm",
    );
    expect(error.cause).toBe(cause);
  });

  it("rejects for a module that is not this library's", async () => {
    const empty = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
    await expectRejects(
      () =>
        loadTagLibModule({
          forceWasmType: "emscripten",
          wasmModule: new WebAssembly.Module(empty),
        }),
      "INITIALIZATION",
    );
  }, 5000);
});
