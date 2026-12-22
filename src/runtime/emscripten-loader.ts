import type { TagLibModule } from "../wasm.ts";
import type { LoadTagLibOptions } from "./loader-types.ts";
import { type EmscriptenFactory, startEmscripten } from "./instantiate-wasm.ts";

async function loadFactory(): Promise<EmscriptenFactory> {
  try {
    const module = await import("../../build/taglib-wrapper.js");
    return module.default as EmscriptenFactory;
  } catch {
    // dist/ is not in the repository, so this import has no type where it was not built.
    const module: unknown = await import("../../dist/taglib-wrapper.js");
    return (module as { default: EmscriptenFactory }).default;
  }
}

/** Load the Emscripten backend, which keeps files in memory. */
export const loadEmscriptenModule = (
  options?: LoadTagLibOptions,
): Promise<TagLibModule> =>
  startEmscripten(
    loadFactory,
    options,
    () => new URL("../../build/taglib-web.wasm", import.meta.url),
  );
