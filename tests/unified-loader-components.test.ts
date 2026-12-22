import { describe, expect, it } from "vite-plus/test";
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
});
