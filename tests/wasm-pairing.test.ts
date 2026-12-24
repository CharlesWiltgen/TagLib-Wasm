/**
 * The Emscripten glue takes only the .wasm of its own build. emcc names imports and exports
 * with single letters, new ones in each build, so in another .wasm the glue would call wrong
 * functions, and any error could come of it.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/index.ts";
import { pair, renameImportModule } from "../scripts/pair-wasm-with-glue.mjs";

const REFUSED = {
  code: "INITIALIZATION",
  message: expect.stringContaining(
    "is of another version of TagLib-Wasm, or for its other backend. Check that the Wasm file can be loaded, and that it is from the same build of the package",
  ) as string,
};

const start = (options: object) =>
  TagLib.initialize({ forceWasmType: "emscripten", ...options });

describe("a .wasm and its glue", async () => {
  const own = await readFile("build/taglib-web.wasm");
  // As this build in all but the name, so that nothing else can refuse it.
  const other = renameImportModule(own, "tl_0123456789abcdef");

  it("are named after the build", async () => {
    const name = /var imports=\{(tl_[0-9a-f]{16}):wasmImports/.exec(
      await readFile("build/taglib-wrapper.js", "utf8"),
    )?.[1];
    const module = await WebAssembly.compile(own);
    const asked = WebAssembly.Module.imports(module).map((i) => i.module);
    expect(name).toBeDefined();
    expect(new Set(asked)).toStrictEqual(new Set([name]));
  });

  it("start together", async () => {
    const wasmModule = await WebAssembly.compile(own);
    for (const options of [{}, { wasmBinary: own }, { wasmModule }]) {
      expect((await start(options)).version()).toContain("TagLib 2");
    }
  });

  // `deno publish` writes "./" before the name in each .wasm of the JSR package.
  it("start together under the name that JSR gives the .wasm", async () => {
    const [{ module }] = WebAssembly.Module.imports(
      await WebAssembly.compile(own),
    );
    const wasmBinary = renameImportModule(own, `./${module}`);
    expect((await start({ wasmBinary })).version()).toContain("TagLib 2");
  });

  it("refuse the .wasm of another build, however it is given", async () => {
    const wasmModule = await WebAssembly.compile(other);
    await expect(start({ wasmBinary: other })).rejects.toMatchObject(REFUSED);
    await expect(start({ wasmModule })).rejects.toMatchObject(REFUSED);
    const dir = await mkdtemp(join(tmpdir(), "taglib-pairing-"));
    try {
      const wasmUrl = join(dir, "taglib-web.wasm");
      await writeFile(wasmUrl, other);
      await expect(start({ wasmUrl })).rejects.toMatchObject(REFUSED);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("refuse the WASI file", async () => {
    const wasmBinary = await readFile("build/taglib-wasi.wasm");
    await expect(start({ wasmBinary })).rejects.toMatchObject(REFUSED);
  });

  it("get the same name from the same bytes, and another from others", () => {
    const glue = "var imports={a:wasmImports};";
    const first = pair(own, glue);
    const second = pair(own, glue);
    expect(second.glue).toBe(first.glue);
    expect(second.wasm.equals(first.wasm)).toBe(true);
    expect(pair(other, glue).glue).not.toBe(first.glue);
    expect(() => pair(own, "")).toThrow("0 import objects");
  });

  describe("cannot be made of a damaged .wasm", () => {
    // Two imports, x.f and x.g, both functions of type 0.
    const imports = [2, 1, 120, 1, 102, 0, 0, 1, 120, 1, 103, 0, 0];
    const wasm = (...sections: number[]) =>
      Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, ...sections);

    it("but of a sound one", () => {
      const sound = wasm(2, 13, ...imports, 0, 1, 0);
      const renamed = [2, 2, 121, 121, 1, 102, 0, 0, 2, 121, 121, 1, 103, 0, 0];
      expect(Uint8Array.from(renameImportModule(sound, "yy"))).toStrictEqual(
        wasm(2, 15, ...renamed, 0, 1, 0),
      );
    });

    it.each([
      ["that ends before a length", [2], "within a number"],
      [
        "that ends within its imports",
        [2, 13, ...imports.slice(0, 9)],
        "within a section",
      ],
      [
        "that ends within a later section",
        [2, 13, ...imports, 0, 9, 0],
        "within a section",
      ],
      [
        "whose section is too short",
        [2, 9, ...imports.slice(0, 9)],
        "within a number",
      ],
      [
        "whose section is too long",
        [2, 14, ...imports, 0],
        "do not end with their section",
      ],
      ["with an endless number", [2, 255, 255, 255, 255, 255, 255], "too long"],
      ["without imports", [0, 1, 0], "no imports"],
    ])("%s", (_, sections, message) => {
      expect(() => renameImportModule(wasm(...sections), "y")).toThrow(message);
    });
  });
});
