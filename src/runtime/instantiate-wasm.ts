import { startupError } from "../errors/unexpected-error.ts";
import type { TagLibModule } from "../wasm.ts";
import type { LoadTagLibOptions } from "./loader-types.ts";
import { guestFunctions } from "./guest-functions.ts";
import { withPropertySpellings } from "./property-spellings.ts";
import { WasiToTagLibAdapter } from "./wasi-adapter/index.ts";

/** Wasm source fields shared by LoadTagLibOptions and UnifiedLoaderOptions. */
type EmscriptenSourceOptions = Pick<
  LoadTagLibOptions,
  "wasmBinary" | "wasmModule" | "wasmUrl"
>;

/**
 * Build the Emscripten module config from the selected Wasm source.
 *
 * `defaultWasmUrl` is where the wrapper resolves `taglib-web.wasm` when no
 * explicit source is given: the build directory on Node, the bundle directory
 * in the browser, and the unified loader's build path. It is a thunk because
 * workerd has no `import.meta.url`: evaluating it eagerly would break the
 * `wasmModule` path before `instantiateWasm` runs.
 *
 * Keys set here must also be listed in `INCOMING_MODULE_JS_API`
 * (build/build-wasm.sh), or Emscripten 6.0.2+ silently ignores them
 * (ASSERTIONS=0).
 *
 * @internal
 */
export function configureEmscriptenModule(
  options: EmscriptenSourceOptions | undefined,
  defaultWasmUrl: () => URL,
  onFailure: (error: unknown) => void,
): Record<string, unknown> {
  const moduleConfig: Record<string, unknown> = {};
  if (options?.wasmModule) {
    configureInstantiateWasm(moduleConfig, options.wasmModule, onFailure);
    return moduleConfig;
  }
  if (options?.wasmBinary) {
    moduleConfig.wasmBinary = options.wasmBinary;
    return moduleConfig;
  }
  // Truthy, not nullish: an empty wasmUrl has always fallen through to the
  // default (the old branches used `else if (options.wasmUrl)`).
  const wasmUrl = options?.wasmUrl || defaultWasmUrl().href;
  moduleConfig.locateFile = (path: string) =>
    path.endsWith(".wasm") ? wasmUrl : path;
  return moduleConfig;
}

/**
 * Configure Emscripten's `instantiateWasm` hook from a precompiled module.
 *
 * Cloudflare Workers (workerd) rejects runtime Wasm compilation, but a static
 * `.wasm` import is already a WebAssembly.Module and instantiating it is
 * allowed. The hook must also be listed in `INCOMING_MODULE_JS_API`
 * (build/build-wasm.sh), or Emscripten silently ignores it.
 *
 * @internal
 */
function configureInstantiateWasm(
  moduleConfig: Record<string, unknown>,
  wasmModule: WebAssembly.Module,
  onFailure: (error: unknown) => void,
): void {
  moduleConfig.instantiateWasm = (
    imports: WebAssembly.Imports,
    success: (
      instance: WebAssembly.Instance,
      module: WebAssembly.Module,
    ) => void,
  ): Record<string, never> => {
    // The glue throws in `success` when the module is not this library's.
    WebAssembly.instantiate(wasmModule, imports)
      .then((instance) => success(instance, wasmModule))
      .catch(onFailure);
    return {};
  };
}

/** What `build/taglib-wrapper.js` exports: the factory of the Emscripten module. */
export type EmscriptenFactory = (config?: object) => Promise<unknown>;

/** That module: its memory, and each function of the C++ code with a `_` before its name. */
type EmscriptenExports = Readonly<Record<string, unknown>> & {
  readonly wasmMemory: WebAssembly.Memory;
};

/** The Emscripten module as the adapter of both backends takes it. It has no files. */
const adapted = (module: EmscriptenExports): TagLibModule =>
  new WasiToTagLibAdapter(
    withPropertySpellings({
      ...guestFunctions(module.wasmMemory, (name) => module[`_${name}`]),
      resetOpenedFileTrace: () => undefined,
      takeOpenedFileIdentities: () => [],
      takeSystemError: () => undefined,
      hostPathFor: () => undefined,
    }),
  );

/**
 * Start the Emscripten module of `loadFactory` from the selected Wasm source. A failure of
 * any part is an INITIALIZATION error with its cause.
 *
 * @internal
 */
export async function startEmscripten(
  loadFactory: () => Promise<EmscriptenFactory>,
  options: EmscriptenSourceOptions | undefined,
  defaultWasmUrl: () => URL,
): Promise<TagLibModule> {
  try {
    const create = await loadFactory();
    // The glue never settles when an `instantiateWasm` hook fails.
    const module = await new Promise<unknown>((resolve, reject) => {
      const config = configureEmscriptenModule(options, defaultWasmUrl, reject);
      create(config).then(resolve, reject);
    });
    return adapted(module as EmscriptenExports);
  } catch (error) {
    throw startupError(error);
  }
}
