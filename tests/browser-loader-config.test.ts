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
import { describe, expect, it, vi } from "vite-plus/test";
import { loadTagLibModule } from "../src/runtime/module-loader-browser.ts";

const { factory } = vi.hoisted(() => ({
  factory: vi.fn<(config?: Record<string, unknown>) => Promise<unknown>>(),
}));

// The loader dynamically imports the build wrapper; the mock resolves the same
// absolute module so no Emscripten build is required for this contract test.
vi.mock("../build/taglib-wrapper.js", () => ({ default: factory }));

const setPropertySpellings = vi.fn<(table: Uint8Array) => boolean>();

/** What the factory resolves to: the one call the loader makes on it. */
function loadedModule() {
  setPropertySpellings.mockReset().mockReturnValue(true);
  return { setPropertySpellings };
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
