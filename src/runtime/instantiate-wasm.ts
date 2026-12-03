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
export function configureInstantiateWasm(
  moduleConfig: Record<string, unknown>,
  wasmModule: WebAssembly.Module,
): void {
  moduleConfig.instantiateWasm = (
    imports: WebAssembly.Imports,
    success: (
      instance: WebAssembly.Instance,
      module: WebAssembly.Module,
    ) => void,
  ): Record<string, never> => {
    void WebAssembly.instantiate(wasmModule, imports).then((instance) => {
      success(instance, wasmModule);
    });
    return {};
  };
}
