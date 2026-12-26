/**
 * @fileoverview Browser loader configuration contract.
 *
 * The browser entry cannot use the WASI loader. These tests pin the two
 * browser-specific decisions `module-loader-browser.ts` makes:
 *   - `wasmUrl` becomes the Emscripten `locateFile` mapping for `.wasm`
 *     requests (and leaves other files alone);
 *   - `wasmBinary` is handed through untouched, with no URL mapping.
 *
 * The real fetch / streaming / ArrayBuffer fallback path is exercised in a
 * web-like runtime by `scripts/workers-smoke.mjs` and in a real browser by the
 * agent-browser harness (`examples/browser/smoke.html`). This test is the
 * cheap, deterministic guard for the loader's own mapping logic.
 */

import { decode } from "@msgpack/msgpack";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { giveCompiledWasm } from "../src/runtime/compiled-wasm.ts";
import type { LoadTagLibOptions } from "../src/runtime/loader-types.ts";
import { loadTagLibModule } from "../src/runtime/module-loader-browser.ts";

const { factory } = vi.hoisted(() => ({
  factory: vi.fn<(config?: Record<string, unknown>) => Promise<unknown>>(),
}));

// The loader dynamically imports the build wrapper; the mock resolves the same
// absolute module so no Emscripten build is required for this contract test.
vi.mock("../build/taglib-wrapper.js", () => ({ default: factory }));

const setPropertySpellings = vi.fn<(table: Uint8Array) => number>();

/** What the factory resolves to: a module that takes the spellings, and does nothing else. */
function loadedModule() {
  setPropertySpellings.mockReset().mockReturnValue(0);
  const wasmMemory = new WebAssembly.Memory({ initial: 1 });
  const functions: Record<string, unknown> = {
    wasmMemory,
    _tl_malloc: () => 1024,
    _tl_set_property_spellings: (at: number, size: number) =>
      setPropertySpellings(
        new Uint8Array(wasmMemory.buffer).slice(at, at + size),
      ),
  };
  // The factory is awaited, so it must not seem to be a promise.
  return new Proxy(functions, {
    get: (target, name: string) =>
      target[name] ?? (name.startsWith("_tl_") ? () => 0 : undefined),
  });
}

describe("browser module loader", () => {
  it("gives the module the property spellings, or refuses it", async () => {
    factory.mockResolvedValueOnce(loadedModule());
    await loadTagLibModule();
    const [table] = setPropertySpellings.mock.calls[0];
    const fields = decode(table) as string[][];
    expect(fields.find(([name]) => name === "ALBUMARTIST")).toContain(
      "ALBUM ARTIST",
    );

    factory.mockResolvedValueOnce({});
    await expect(loadTagLibModule()).rejects.toThrow(
      /another version of TagLib-Wasm/,
    );
  });

  it("maps .wasm requests to wasmUrl and leaves other files alone", async () => {
    factory.mockResolvedValueOnce(loadedModule());
    const wasmUrl = "https://cdn.example.test/taglib-web.wasm";

    await loadTagLibModule({ wasmUrl });

    const config = factory.mock.calls.at(-1)?.[0] as {
      locateFile?: (path: string) => string;
    };
    expect(config.locateFile).toBeTypeOf("function");
    expect(config.locateFile?.("taglib-web.wasm")).toBe(wasmUrl);
    expect(config.locateFile?.("taglib-wrapper.js")).toBe("taglib-wrapper.js");
  });

  it("passes wasmBinary through without installing a URL mapping", async () => {
    factory.mockResolvedValueOnce(loadedModule());
    const wasmBinary = new Uint8Array([0x00, 0x61, 0x73, 0x6d]);

    await loadTagLibModule({ wasmBinary });

    const config = factory.mock.calls.at(-1)?.[0] as {
      wasmBinary?: Uint8Array;
      locateFile?: unknown;
    };
    expect(config.wasmBinary).toBe(wasmBinary);
    expect(config.locateFile).toBeUndefined();
  });

  it("resolves the default wasm URL next to the browser bundle", async () => {
    factory.mockResolvedValueOnce(loadedModule());

    await loadTagLibModule();

    const config = factory.mock.calls.at(-1)?.[0] as {
      locateFile?: (path: string) => string;
    };
    const resolved = config.locateFile?.("taglib-web.wasm");
    expect(resolved).toBeTypeOf("string");
    expect(new URL(resolved!).pathname.endsWith("/taglib-web.wasm")).toBe(true);
  });

  it("starts the module that the Workers entry gave, unless the caller names a source", async () => {
    giveCompiledWasm({});
    onTestFinished(() => giveCompiledWasm(undefined));
    const configured = async (options?: LoadTagLibOptions) => {
      factory.mockResolvedValueOnce(loadedModule());
      await loadTagLibModule(options);
      return Object.keys(factory.mock.calls.at(-1)?.[0] ?? {});
    };

    expect({
      nothing: await configured(),
      backendOnly: await configured({ forceWasmType: "emscripten" }),
      wasmUrl: await configured({ wasmUrl: "https://cdn.example.test/a.wasm" }),
      wasmBinary: await configured({ wasmBinary: new Uint8Array(4) }),
    }).toEqual({
      nothing: ["instantiateWasm"],
      backendOnly: ["instantiateWasm"],
      wasmUrl: ["locateFile"],
      wasmBinary: ["wasmBinary"],
    });
  });

  it("propagates an Emscripten factory failure", async () => {
    factory.mockRejectedValueOnce(new Error("wasm instantiation failed"));

    await expect(loadTagLibModule()).rejects.toThrow(
      "wasm instantiation failed",
    );
  });

  it("instantiates a precompiled wasmModule through instantiateWasm", async () => {
    const wasmModule = {} as WebAssembly.Module;
    const instance = {} as WebAssembly.Instance;
    const instantiate = vi.fn(async () => instance);
    const spy = vi
      .spyOn(WebAssembly, "instantiate")
      .mockImplementation(instantiate);
    factory.mockResolvedValueOnce(loadedModule());

    try {
      await loadTagLibModule({ wasmModule });

      const config = factory.mock.calls.at(-1)?.[0] as {
        instantiateWasm?: (
          imports: WebAssembly.Imports,
          success: (i: WebAssembly.Instance, m: WebAssembly.Module) => void,
        ) => unknown;
        locateFile?: unknown;
      };
      expect(config.instantiateWasm).toBeTypeOf("function");
      expect(config.locateFile).toBeUndefined();

      const success = vi.fn();
      config.instantiateWasm?.({}, success);
      await vi.waitFor(() => {
        expect(success).toHaveBeenCalledWith(instance, wasmModule);
      });
      expect(instantiate).toHaveBeenCalledWith(wasmModule, {});
    } finally {
      spy.mockRestore();
    }
  });
});
