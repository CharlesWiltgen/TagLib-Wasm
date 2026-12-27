import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { loadUnifiedTagLibModule } from "../src/runtime/unified-loader/index.ts";

describe("the unified loader in auto mode", () => {
  it("loads the WASI backend in Node.js", async () => {
    const module = await loadUnifiedTagLibModule();

    expect(module.runtime.environment).toStrictEqual("node-wasi");
    expect(module.isWasi).toStrictEqual(true);
    expect(module.isEmscripten).toStrictEqual(false);
    const handle = module.createFileHandle();
    expect(handle.isValid()).toStrictEqual(false);
    handle.destroy();
  });

  describe("where Node.js is too old for WASI", () => {
    afterEach(() => vi.restoreAllMocks());

    it("falls back to Emscripten, and names no flag that Node.js 20 refuses", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(WebAssembly, "validate").mockReturnValue(false);
      vi.spyOn(WebAssembly, "compile").mockRejectedValueOnce(
        new WebAssembly.CompileError("invalid value type 'exn'"),
      );
      const module = await loadUnifiedTagLibModule();
      expect([module.isWasi, warn.mock.calls]).toStrictEqual([
        false,
        [
          [
            `[taglib-wasm] WASI unavailable: Node.js ${process.versions.node} is too old for it. ` +
              "Falling back to Emscripten, which reads whole files into memory. " +
              "Update Node.js to use WASI.",
          ],
        ],
      ]);
    });
  });
});
