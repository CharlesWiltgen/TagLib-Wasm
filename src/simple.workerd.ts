/**
 * `taglib-wasm/simple` in Cloudflare Workers, which refuse to compile Wasm while they run. The import
 * below is compiled at deployment.
 *
 * package.json must name this file in `sideEffects`, or bundlers drop the call.
 *
 * @module simple/workerd
 */

import wasmModule from "../build/taglib-web.wasm";
import { giveCompiledWasm } from "./runtime/compiled-wasm.ts";

giveCompiledWasm(wasmModule);

export * from "./simple.browser.ts";
