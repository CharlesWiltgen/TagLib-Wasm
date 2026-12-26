/**
 * `taglib-wasm` in Cloudflare Workers, which refuse to compile Wasm while they run. The import
 * below is compiled at deployment.
 *
 * package.json must name this file in `sideEffects`, or bundlers drop the call.
 *
 * @module index/workerd
 */

import wasmModule from "../build/taglib-web.wasm";
import { giveCompiledWasm } from "./runtime/compiled-wasm.ts";

giveCompiledWasm(wasmModule);

export * from "./index.browser.ts";
